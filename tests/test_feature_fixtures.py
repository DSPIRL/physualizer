"""The calibration fixtures of the web app against the server's own feature extraction."""

import base64
import importlib.util
import json
from types import ModuleType
from typing import Any

from tests import REPOSITORY


def _load() -> ModuleType:
    """Import scripts/feature_fixtures.py, which is no package."""
    spec = importlib.util.spec_from_file_location(
        "feature_fixtures", REPOSITORY / "scripts" / "feature_fixtures.py"
    )
    assert spec is not None
    assert spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


feature_fixtures = _load()

BAND_TOLERANCE = 2


def _bands(encoded: str) -> memoryview:
    """Return the little-endian u16 spectrum levels of a fixture."""
    return memoryview(base64.b64decode(encoded)).cast("H")


def _bands_match(stored: str, built: str) -> bool:
    """Tell whether two encoded spectra match within float rounding."""
    left, right = _bands(stored), _bands(built)
    return len(left) == len(right) and all(
        abs(a - b) <= BAND_TOLERANCE for a, b in zip(left, right, strict=True)
    )


def _matches(stored: Any, built: Any) -> bool:
    """Tell whether a fixture matches a fresh build, spectrum levels within float rounding."""
    if isinstance(stored, dict) and isinstance(built, dict):
        return stored.keys() == built.keys() and all(
            _bands_match(value, built[key]) if key == "bands" else _matches(value, built[key])
            for key, value in stored.items()
        )
    if isinstance(stored, list) and isinstance(built, list):
        return len(stored) == len(built) and all(
            _matches(a, b) for a, b in zip(stored, built, strict=True)
        )
    return bool(stored == built)


def test_fixtures_are_what_the_pinned_server_makes() -> None:
    """The stored frames are those the server's tap and FeatureExtractor make of each signal."""
    stored = json.loads(feature_fixtures.FIXTURE.read_text())
    assert _matches(stored, feature_fixtures.build())


def test_fixtures_cover_each_kind_of_signal() -> None:
    """Every signal has its waveform and the features the web app calibrates."""
    stored = json.loads(feature_fixtures.FIXTURE.read_text())
    assert stored["sample_rate"] == 48_000
    for signal in stored["signals"]:
        assert len(signal["waveform"]["end_us"]) == 93
        assert len(signal["spectrum"]["timestamps_us"]) == 59
        assert len(signal["loudness"]["values"]) == 59
    assert any(signal["peak"]["values"] for signal in stored["signals"])
