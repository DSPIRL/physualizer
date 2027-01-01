# Physualizer

A music visualizer plugin for [Music Assistant](https://www.music-assistant.io/) with a WebGL2 preset engine. See [SPEC.md](SPEC.md).

It needs Music Assistant 2.12 or newer: it draws the server's visualizer data of a player, which is mono, so a preset's `audio.balance` is always 0. Sources without visualizer data, such as AirPlay or Spotify Connect receivers, show that they have nothing to draw.

## Setup

Requires [mise](https://mise.jdx.dev/) and ffmpeg 8 or newer.

```sh
mise install
mise run setup
```

## Run

```sh
mise run web:build   # build the web app into providers/physualizer/www
mise run run         # dev-mode Music Assistant on http://localhost:8095 with the provider loaded
```

## Release

```sh
mise run release-dry   # build the release into dist/ and check it as the community catalog will
```

Every push to main runs `.github/workflows/ci.yml`: lint, tests and `release-dry`. Pushing a tag `vX.Y.Z` that names the version in `pyproject.toml` runs `.github/workflows/release.yml`: it waits for a passing CI run of the tagged commit (start one from the Actions tab on the tag if it has none), lints, tests, builds the web app, points the tag at a release commit that adds `www/`, `LICENSE` and `THIRD_PARTY_NOTICES.txt` to the provider folder, and drafts the GitHub release. Write its text, which the Marketplace shows as "What's new", then publish it; the community catalog installs from published releases, and publishing a stable release points the `release` branch at the release commit. The web app is never committed on main, so the Music Assistant DEV SERVER add-on needs a ref that holds it: set its `provider_repo` option to `DSPIRL/physualizer@release` for the newest release or `DSPIRL/physualizer@vX.Y.Z` for one release. `dist/physualizer-X.Y.Z/` holds the same `providers/physualizer` tree.

The server keeps its data in `.data/`; delete it to start over. On first start, create the admin user, add a music source and a player, then enable **Physualizer** under Settings > Plugins.

The visualizer opens from Music Assistant's menu (Physualizer page), or at `http://localhost:8095/physualizer/` with a Music Assistant token.

## Develop

```sh
mise run web:dev   # web app dev server
mise run test      # Python and web tests
mise run lint      # ruff, mypy, codespell, tsc
mise run bench     # headless CPU benchmark
```

The CPU benchmark uses 300 warmup frames and 3000 measured frames per workload. Override these with `BENCH_WARMUP` and `BENCH_FRAMES`. Save JSON with `BENCH_OUTPUT=bench/result.cpu.json mise run bench`; the path is relative to `web/`. The recorded baseline is `web/bench/baseline.cpu.json`.

For renderer measurements, run `mise run web:dev`, open `http://localhost:5173/bench/`, and select **Run all presets**. Keep the tab visible, then download the JSON results. The development page renders detached canvases at 960 × 540 or 1920 × 1080 with fixed synthetic audio, three synthetic Butterchurn reference presets and four MilkDrop presets vendored from butterchurn-presets 2.4.7 in `web/bench/presets/`. It reports CPU median/p95 and mean per frame, raw GPU median/p95 timings and missing GPU samples. Open `http://localhost:5173/bench/?low_power` to measure the native presets with the `low_power` flag's renderer settings and 30 fps cadence; each row records its canvas and internal size. The provider build excludes the benchmark page.
