"""
Feature flags and server-wide display defaults set in the plugin settings.

Each flag of the web app is a three-state setting: the web app's own default, on or off.
A display applies the flags that are on or off beneath its ``flags`` address parameter.
With the ``server_defaults`` flag on, plain settings give every display its starting
preset, switching, Safe Mode and power choices, beneath the display's own choices.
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
    "server_features",
    "imported_shaders",
    "legacy_milkdrop",
    "preset_store",
    "particles",
    "text_labels",
    "spectrogram",
    "hud",
    "embed_mode",
    "safe_mode",
    "tap_sync",
    "customizer",
    "preset_browser",
    "onboarding",
    "player_picker",
    "server_defaults",
    "settings_reset",
    "studio",
    "studio_listen",
    "studio_guide",
    "ingress",
    "frame_feed",
    "app_audio",
    "app_player",
    "frame_polling",
    "low_power",
    "debug_hud",
)


SETTINGS_FLAG = "server_defaults"
NO_PRESET = "none"
SWITCH_MODES = ("manual", "timer", "track")
SAFE_MODES = ("off", "device", "always")
DEFAULT_SAFE_MODE = "device"
MIN_TIMER_SECONDS = 5
MAX_TIMER_SECONDS = 3600
DEFAULT_TIMER_SECONDS = 60
FLAG_SETTINGS = {
    "low_power": "low_power",
    "show_studio": "studio",
    "own_shaders": "imported_shaders",
    "milkdrop_presets": "legacy_milkdrop",
    "track_info": "text_labels",
}
WEB_FLAG_DEFAULTS = {
    "low_power": False,
    "studio": True,
    "imported_shaders": False,
    "legacy_milkdrop": False,
    "text_labels": True,
}


def settings_enabled(get_value: Callable[[str], Any]) -> bool:
    """
    Return whether the plain settings replace the flags on the settings page.

    :param get_value: Reads a setting's current value by key.
    """
    return bool(get_value(FLAG_PREFIX + SETTINGS_FLAG) != OFF)


def flag_setting(get_value: Callable[[str], Any], key: str) -> bool:
    """
    Return a plain setting that stands for a flag, falling back to that flag's own setting.

    :param get_value: Reads a setting's current value by key.
    :param key: The plain setting.
    """
    value = get_value(key)
    return value if isinstance(value, bool) else flag_default(get_value, key)


def flag_default(get_value: Callable[[str], Any], key: str) -> bool:
    """
    Return the value a plain setting starts from: its flag's own setting, else the web default.

    :param get_value: Reads a setting's current value by key.
    :param key: The plain setting.
    """
    name = FLAG_SETTINGS[key]
    flag = get_value(FLAG_PREFIX + name)
    return flag == ON if flag in (ON, OFF) else WEB_FLAG_DEFAULTS[name]


def config_entries(
    get_value: Callable[[str], Any], presets: list[tuple[str, str]]
) -> tuple[ConfigEntry, ...]:
    """
    Return the plain settings and the feature flags, each shown or hidden by server_defaults.

    :param get_value: Reads a setting's current value by key.
    :param presets: The id and name of each preset a display can start on.
    """
    plain = settings_enabled(get_value)
    main = (
        ConfigEntry(
            key="default_preset",
            type=ConfigEntryType.STRING,
            default_value=NO_PRESET,
            required=False,
            options=[
                ConfigValueOption(NO_PRESET),
                *(ConfigValueOption(preset_id, title=name) for preset_id, name in presets),
            ],
        ),
        ConfigEntry(
            key="switch_mode",
            type=ConfigEntryType.STRING,
            default_value="manual",
            required=False,
            options=[ConfigValueOption(mode) for mode in SWITCH_MODES],
        ),
        ConfigEntry(
            key="switch_timer",
            type=ConfigEntryType.INTEGER,
            default_value=DEFAULT_TIMER_SECONDS,
            required=False,
            range=(MIN_TIMER_SECONDS, MAX_TIMER_SECONDS),
            depends_on="switch_mode",
            depends_on_value="timer",
        ),
        ConfigEntry(
            key="favourites_only",
            type=ConfigEntryType.BOOLEAN,
            default_value=False,
            required=False,
            depends_on="switch_mode",
            depends_on_value_not="manual",
        ),
        ConfigEntry(
            key="safe_mode",
            type=ConfigEntryType.STRING,
            default_value=DEFAULT_SAFE_MODE,
            required=False,
            options=[ConfigValueOption(mode) for mode in SAFE_MODES],
        ),
    )
    flag_backed = tuple(
        ConfigEntry(
            key=key,
            type=ConfigEntryType.BOOLEAN,
            default_value=flag_default(get_value, key),
            required=False,
            category="generic" if key == "low_power" else "advanced",
            advanced=key != "low_power",
        )
        for key in FLAG_SETTINGS
    )
    flags = tuple(
        ConfigEntry(
            key=FLAG_PREFIX + name,
            type=ConfigEntryType.STRING,
            default_value=DEFAULT,
            required=False,
            options=[ConfigValueOption(value) for value in (DEFAULT, ON, OFF)],
            category="advanced",
            advanced=True,
            hidden=plain,
        )
        for name in FLAGS
    )
    for entry in (*main, *flag_backed):
        entry.hidden = not plain
    return (*main, *flag_backed, *flags)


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
    if settings_enabled(get_value):
        for key, name in FLAG_SETTINGS.items():
            overrides.pop(name, None)
            value = flag_setting(get_value, key)
            if value != WEB_FLAG_DEFAULTS[name]:
                overrides[name] = value
    return overrides


def server_defaults(get_value: Callable[[str], Any]) -> dict[str, Any] | None:
    """
    Return the starting choices every display gets beneath its own, or None when turned off.

    :param get_value: Reads a setting's current value by key.
    """
    if not settings_enabled(get_value):
        return None
    preset = get_value("default_preset")
    mode = get_value("switch_mode")
    timer = get_value("switch_timer")
    safe = get_value("safe_mode")
    return {
        "preset": preset if isinstance(preset, str) and preset and preset != NO_PRESET else None,
        "mode": mode if mode in SWITCH_MODES else "manual",
        "timer_seconds": (
            max(MIN_TIMER_SECONDS, min(MAX_TIMER_SECONDS, timer))
            if isinstance(timer, int) and not isinstance(timer, bool)
            else DEFAULT_TIMER_SECONDS
        ),
        "favourites_only": get_value("favourites_only") is True,
        "safe_mode": safe if safe in SAFE_MODES else DEFAULT_SAFE_MODE,
    }


def display_defaults(defaults: dict[str, Any] | None) -> dict[str, Any]:
    """
    Return the display settings a display gets until it makes its own choice.

    :param defaults: The server defaults, or None when turned off.
    """
    if defaults is None:
        return {}
    return {
        "mode": defaults["mode"],
        "timer_seconds": defaults["timer_seconds"],
        "favourites_only": defaults["favourites_only"],
        "last_preset_id": defaults["preset"],
    }
