"""The calibration fixtures of the web app against the server's own feature extraction."""

import importlib.util
import json
from types import ModuleType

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


def test_fixtures_are_what_the_pinned_server_makes() -> None:
    """The stored frames are those the server's tap and FeatureExtractor make of each signal."""
    stored = json.loads(feature_fixtures.FIXTURE.read_text())
    assert stored == feature_fixtures.build()


def test_fixtures_cover_each_kind_of_signal() -> None:
    """Every signal has its waveform and the features the web app calibrates."""
    stored = json.loads(feature_fixtures.FIXTURE.read_text())
    assert stored["sample_rate"] == 48_000
    for signal in stored["signals"]:
        assert len(signal["waveform"]["end_us"]) == 93
        assert len(signal["spectrum"]["timestamps_us"]) == 59
        assert len(signal["loudness"]["values"]) == 59
    assert any(signal["peak"]["values"] for signal in stored["signals"])
