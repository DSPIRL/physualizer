# Physualizer — Specification (draft 2)

Physualizer is a music visualizer plugin for [Music Assistant](https://www.music-assistant.io/) (MA). It is a modern WebGL2/TypeScript successor to MA's MilkDrop (Butterchurn) visualizer: a layered rendering engine with simulation primitives, driven by presets that users can import, tweak and author.

Status: draft. Items marked **[on hold]** wait on something outside the spec.

## 1. Goals and non-goals

### Goals (v1)
- An MA server plugin that relays Music Assistant's visualizer data of a player and serves the Physualizer web app.
- A preset engine supporting expressions, user GLSL shaders, a fixed layer stack, and simulation primitives.
- Preset import/export, server-side preset storage, a bundled starter pack, and an in-app authoring Studio.
- Playback of user-imported legacy MilkDrop presets through bundled Butterchurn (behind a flag).
- Runs on current desktop browsers. Tablet / wall-panel targets are **[on hold]** until reference devices are available.

### Non-goals (v1)
- JavaScript in presets (a sandboxed tier may be added in a later format version).
- Preset image assets, multi-pass render graphs, hosted preset gallery, URL/QR sharing.
- Google Cast receivers, TV browsers, MA remote access over WebRTC.
- Pointer and touch input to presets.
- Identical animation across several displays showing the same player (displays share audio timing only).
- Conversion of `.milk` presets into the Physualizer format.

## 2. Delivery path

1. **Local**: develop and test on a local MA server running from source, loading the Physualizer provider from this repository with `--dev-providers-dir`.
2. **Community catalog**: publish as an MA community provider (a public GitHub repository with tagged releases), installable from the MA Marketplace, including the Home Assistant add-on.
3. **Upstream**: MA does not accept core-frontend UI for community plugins and requires shown user demand before accepting enhancements. Gather demand through an MA feature request (swappable visualizer renderers, with Physualizer as the demonstration), then propose either a renderer extension point or Physualizer itself to the main repository. Physualizer coexists with the MilkDrop plugin.

### 2.1 Repository layout
- One repository (on GitHub, with tagged releases for the catalog) holds:
  - the engine and web app (TypeScript), with a development harness and tests;
  - the Python provider in `providers/physualizer/`, which bundles the built web app.
- A fork of `music-assistant/frontend` is only needed later, for the now-playing integration.

### 2.2 v1 done when
- A bundled physics preset (an inflatable air dancer) looks and feels right.
- At least 5 MilkDrop-style starter presets exist in the Physualizer format.
- It works through Home Assistant Ingress on a Home Assistant OS install.

The visualizer ships first as its own fullscreen page served by the plugin. Integration behind MA's now-playing views follows via an upstream frontend change.

## 3. Architecture

```mermaid
flowchart LR
  subgraph MA server
    P[MA visualizer data] --> T[Physualizer tap]
    T --> R[Relay WebSocket]
    M[Player / queue state] --> R
    S[Preset store] --> API[Preset API]
    W[Static web app]
  end
  subgraph Browser
    R --> C[Feed client + clock sync]
    C --> A[Audio analysis]
    A --> E[Engine]
    API --> PM[Preset manager]
    PM --> E
    E --> G[WebGL2 canvas]
    UI[HUD / Studio] --> PM
  end
```

### 3.1 Server plugin (Python MA provider)
- Subscribes to Music Assistant's visualizer data (`mass.streams.visualizer`, Music Assistant 2.12 and later) for each watched player: one shared subscription per player, whatever number of displays watch it, ended when the last one leaves or the provider unloads. It never reads the playback buffer itself; a server without the visualizer data gets the status `unsupported`.
- The optional types (spectrum, loudness, peak) are subscribed to only while a display asks for them, and only on a server that computes them.
- Beats of a whole track, which the visualizer data hands out at once, are held back and released 5 s ahead of being heard.
- While a player plays and no visualizer data has come for 3.5 s, or the newest waveform ended more than 3.5 s ago, the status is `waiting_data` until data comes again; a player that plays while its Music Assistant queue does not (a live source such as AirPlay or Spotify Connect receivers or an input) gets `no_visualizer`. Dolby Atmos passthrough is not told apart and stays `waiting_data`.
- Following the playing player prefers one whose Music Assistant queue plays, then one that plays a live source, and moves to a queue when one starts. Each display's queue holds at most 4096 frames.
- A user may view the players Music Assistant gives them access to, and the private player of their own browser or app.
- Serves a WebSocket relay route and the static web app on the MA webserver.
- Provides track metadata (title, artist, album), the artwork palette and the artwork itself for the viewed player.
- Stores presets server-side, shared by all displays.
- Exposes plugin configuration (feature flags, defaults).
- Writes capability and error reports from displays to the MA server log (like the MilkDrop plugin's `report_capability`). Nothing leaves the local network.
- Operates independently of the MilkDrop plugin. A development mode may connect the web app to the MilkDrop relay.

### 3.2 Audio feed protocol
- Transport: WebSocket on the MA webserver; also reachable through Home Assistant Ingress.
- Auth: first message `{"type":"auth","token":...,"player":...}` → `auth_ok`; close code 4001 on failure, 4003 when no `client/hello` comes in time. Ingress connections are authenticated by HA headers and **do not** receive `auth_ok`; the client must not block on it.
- Content:
  - Waveform frames (protocol 2, extension `waveform`): binary kind 4, a 24-byte header (kind u8; sample format u8: 1 u8 with 128 as zero, 2 int16 LE; channels u8; reserved u8; samples per channel u16 LE; reserved u16; generation u32 LE; sample rate u32 LE; end timestamp i64 LE, the server-clock µs at which the window's last sample has been heard) and the interleaved samples. The visualizer data is forwarded as it comes: 1024 mono u8 samples per window at its own rate (the track's, at most 48 kHz), windows back to back.
  - Spectrum, loudness and peak frames (extensions `spectrum`, `loudness`, `peak`, offered when the server computes them; a display asks for them in `types`): kinds 5, 6 and 7, a 16-byte header (kind u8; reserved u8; value count u16 LE; generation u32 LE; timestamp i64 LE) and the values: 64 mel bands 40 Hz–16 kHz as u16 LE, 0..65535 for -60..0 dB; loudness as one such u16; a peak's strength as one u8.
  - Beat and downbeat schedule entries (kind 2), from Smart Fades' analysis when the server has it.
  - Artwork palette updates.
  - Artwork (extension `artwork`): binary kind 3, an 8-byte header (kind u8, format u8: 0 none, 1 JPEG, 2 PNG, 3 WebP; reserved u16; artwork id u32 LE, rising with each change) and the encoded image, at most 512 KiB; format 0 with no image clears it. The provider sends a 512 px JPEG thumbnail whenever the player's image changes and replays the current one to viewers that join; a full viewer queue never drops it. Artwork frames belong to no stream generation.
  - Track metadata updates (title, artist, album, duration).
  - While a display follows whichever player plays, `{"type":"playing","count":n}`: how many players it may view and could follow are playing, those hidden in the UI too, after its hello and whenever the number changes.
  - Stream lifecycle: `start`, `clear`, `end`, each carrying a stream generation id; `start` and `clear` also carry the sample rate of the waveform from then on.
  - Clock sync request/reply.
- The protocol carries an explicit version, 2 since the move to the visualizer data. The client rejects incompatible versions with a visible message naming supported MA/plugin versions and stops reconnecting; the server answers a `client/hello` without a common version with a `protocol` error and close code 4002 before anything else is allowed, so a display from before the change can never reach a player's stream.
- Frame lengths, types and message sizes are validated; malformed frames are dropped.

#### 3.2.1 Frame transport
The MA app shows the provider page in a sandboxed frame whose policy forbids WebSockets (`connect-src 'none'`); the app relays the page's `fetch` calls to the page's own paths, streamed responses included on the home network, whole responses only over Remote Access.

Audio in the frame comes from the app itself (flag `app_audio`, default on): the page calls `window.musicAssistant.watchVisualizer({types, player}, onFrame)` with waveform, beat and color, and the spectrum with `server_features`, and the player the chooser names (none follows the player selected in the app, labelled "Follow app player". An app that tells the watch which player it watches sends a `{type: "player", player}` frame before any other and again whenever another player is selected in the app, `null` without one it may show; with flag `app_player` (default on), once such a frame came in the current watch, the page moves the controls onto that player with `player/select`, one choice at a time and always toward the latest player named, and shows its track info, artwork, status and player name however many players play and also while it is paused, but only while the server's latest `player` message since the controls connected names it. It shows none of them for `null`, during a switch, while the controls are lost or reconnecting, after the player is gone, or while a choice made in the chooser runs; the controls stay where they are for `null`. A choice lost to a timeout or a dropped connection is sent again after 2 s and on reconnect; one the server refuses is not, and shows nothing until the app names that player again. A choice in the chooser pauses the following until it ends and wins over it. Until such a frame comes, as with apps that never send one, a page cannot learn which player the app selected, so it shows track info and artwork only while the controls are connected and their latest count says exactly one player plays, and the watch is delivering audio, a waveform frame within the last second; losing the controls, a stopped watch, a new watch or a quiet one hides them until all of that holds again, and a new or restarted watch waits for its own player frame. The colors always come from the watch). The app hands each frame over when it is due and several may come at once, so the page keeps no server clock: it stamps each waveform frame on a local timeline and feeds the same resampler and analysis. Frames that arrive together form a batch, which holds the frames that fell due since the batch before, so the timeline is paced by the time each batch covers over the samples in it, smoothed, and never by the spacing inside a batch; the first two batches wait until that is known. Any playback speed from 0.25× to 4× stays continuous, however the app groups its frames, and the timeline starts over only when it drifts more than 500 ms from the clock, as after a stalled tab; beats apply when they arrive; spectrum levels (0 to 1) go back to the 16-bit bands of the wire, and as the app hands frames over in the order of their stamps, each spectrum frame is stamped half a paced frame after the end of the waveform frame before it, that is halfway to the expected end of the next one, where its window's middle lies; a new sample rate restarts the timeline and `stopped` clears it. The watch stops while the page is hidden and starts again, from a clear history, when it shows. Tap to sync can only delay the visuals there, and says so. An app without `watchVisualizer` (the mobile app) still takes audio from the stream where it can; when the stream fails there, the page shows a card, which can be closed, with an "Open in browser" link (`<a href="./" target="_blank">`, which the app opens in a tab of its own). The Studio opens from the frame as a real `<a target="_blank">` link.

The track, artwork, player choice and preset store reach the frame as the same protocol v2 messages over a stream pair under the page address (flag `frame_feed`, default on; also a plugin setting that turns the endpoints off). With app audio the viewer's `client/hello` asks for no types, so no audio and no clock pings go over the relayed requests:
- **`GET stream`** — one long streamed response (`application/vnd.physualizer.stream`) of records: kind (u8), payload length (u32 LE, at most 1 MiB), payload.
  - `4` open: the stream id (ASCII), always the first record.
  - `1` text: one protocol text message (UTF-8 JSON), starting with `hello`.
  - `2` binary: one protocol binary frame.
  - `3` close: close code (u16 LE) then a UTF-8 reason, as a WebSocket close frame would carry; the stream then ends. 4001, 4002 and 4003 mean what they mean on the WebSocket.
  - `5` revision: the revision of the last record in a polled body (ASCII decimal).
  - `0` keepalive: empty, sent every 15 s; unknown kinds are skipped.
- **`GET poll`** (flag `frame_polling`, default on; also a plugin setting) — where the app can not stream, as over Remote Access. Without parameters it opens a session and answers with its records; `poll?stream=<id>&after=<revision>` answers the records after that revision led by a revision record, or `204` when there are none. Records are held until a poll is past them, so a lost answer is sent again; an answer carries at most 256 KiB, its revision record included; a single message too large for that is logged and goes as a `too_large` error when it answers a request, and not at all otherwise; the viewer polls again soon after any answer, every 2 s otherwise and every 15 s while hidden, one poll at a time, and at once on a color frame from the app. A polled session never carries audio, and artwork over 192 KiB goes as no artwork. A session falls away after 60 s without a poll or 2 MiB of unread records.
- **`POST send?stream=<id>`** — a JSON array of 1–32 client messages (`client/hello`, `client/time`, `client/report`, requests), at most 512 KiB, answered `204`. The viewer posts one batch at a time, in order. A polling viewer keeps a post under 40 KiB and answers a request too large for Remote Access (or one the app refuses with `413`) itself with a `too_large` error.
- Auth: the page session is the credential. MA re-checks the address, user and scope on every request; the stream or poll and its posts must come through the same page address and user (else `404`), and a request without a page user gets `401`. No `auth` message is sent.
- Bounds: at most 8 open streams and polled sessions per user (`429`), an inbox of 64 posted messages (`429` when a post does not fit), the same bounded outbound queue as the WebSocket. A stream without `client/hello` within 3 s, a polled session within 10 s, is closed with 4003, which a display treats as a failed connection rather than a protocol mismatch, and a framed display treats a stream closed that way as a failed frame feed; a viewer that has gone is noticed at the next write and its session, tap and posts are dropped.
- Client: anything but `204` from a post, an end of stream without a close record, or no open record in time counts as close code 1006 and reconnects with the usual backoff. With app audio the stream has 2 s to open and the viewer then polls for the rest of the page's life; without it the stream has 10 s, and if it never opens the page shows that live audio needs the page in its own window.
- The served page carries the flags the settings turn on or off beside the defaults, since the frame has no storage to remember them from an earlier hello.

### 3.3 Web app
- TypeScript, raw WebGL2, Vite. Tool versions managed by mise.
- No CDN or network dependencies at runtime; all code and bundled presets ship with the plugin.
- All UI strings are translatable from day one using MA's translation setup.
- Same-origin page; authentication reuses the MA web session token when available, otherwise prompts. "Remember on this device" is opt-in. Tokens never appear in URLs, presets, exports or logs.

## 4. Audio analysis (browser)

Derived from the waveform per display in a Web Worker after clock-synchronised scheduling; results are posted to the render loop. A waveform faster than 22.05 kHz is low-pass filtered and resampled to 22.05 kHz across frames and cut into whole 1024-sample blocks, each keeping the server-clock time of its last sample, so analysis is the same whatever the track's rate. Frames follow on from each other while the spacing of their end times matches the one seen before within a quarter, so a change of playback speed keeps one stream and block times follow the server clock at any speed; a frame that does not follow starts the resampler over. When no block has been heard for a second the features fall back to rest until data resumes:

| Input | Description |
|---|---|
| `audio.rms` | Overall level |
| `audio.bass`, `audio.mid`, `audio.treb` | Three-band energies |
| `audio.bands[n]` | Perceptual bands (sub-bass … air) |
| `audio.flux`, `audio.centroid` | Spectral flux and centroid |
| `audio.balance` | Stereo balance; always 0, as the visualizer data is mono |
| `*_fast`, `*_slow` | Fast and slow envelopes for each of the above |
| `audio.waveform`, `audio.spectrum` | Textures available to shaders |
| `beat.downbeat`, `beat.pulse`, `beat.source` | Beat events; `source` is `ma` or `estimated` |

- Auto-gain normalises levels against a rolling slow envelope, with a gain floor so silence is not amplified into noise.
- With the `server_features` flag (default on) a display asks for MA's 64-band spectrum, which MA computes from 16-bit audio, when the server offers it. Each block takes the spectrum frame stamped nearest its middle (frames are stamped at the middle of their window), within 40 ms scaled by the playback speed. The band powers are calibrated onto the waveform path's spectrum, so every input above keeps its meaning and range while quiet passages below the 8-bit waveform's resolution keep their detail. The display moves between the two over a quarter second, keeping the flux of each apart, and analyses the waveform alone while no spectrum comes. A reset or a new stream drops the spectrum frames it holds.
- When MA downbeats are unavailable, a client-side onset estimator provides beat events with `beat.source = "estimated"`.
- While a running stream waits for data (`waiting_data`), the display says so but keeps the stream and its scheduled beats; only the features rest, and the stream carries on with the next frame or `playing`. A stream that ends or is replaced is cleared.
- Silence, pause, stream end, and "no visualizer audio" (sources without visualizer data) are distinct engine states exposed to presets (`stream.state`).

### 4.1 Synchronisation
- Client clock syncs to the server periodically; small drift is slewed, discontinuities (server restart, seek) reset scheduling.
- Late frames are discarded; future scheduling is bounded.
- Each player has a user-adjustable sync offset (persisted per display) with a tap-to-sync helper.
- Player switches, seeks, `clear` and `end` invalidate scheduled data by stream generation.

### 4.2 Player selection
A display shows the player passed as `?player=`, else the user's last-chosen player, else whichever player is playing (sticky until it stops).

## 5. Engine

### 5.1 Layer stack (fixed)
1. **Background** — fullscreen shader layer.
2. **Feedback** — previous frame, warped by a preset-defined warp (MilkDrop-style).
3. **Scene** — 2D SDF shapes, waveform/spectrum lines, simulation bodies, particles, text labels.
4. **Post** — fullscreen post-effect shader.

Each layer is optional in a preset.

The scene layer has a 2D camera (pan, zoom, rotation, shake) that presets drive from expressions. Safe Mode disables shake.

### 5.2 Primitives
- **Shader layers**: GLSL ES 3.00 fragment shaders with an engine-provided prelude and Physualizer-named uniforms (e.g. `u_time`, `u_audio_bass`), plus `spectrum(x)`, `spectrogram(x, age)` (the spectrum `age` × 3.2 s ago, 0 = now, 1 = oldest; capability `spectrogram`; `spectrogramLine(i, lines)` gives the age of line `i` of `lines` evenly spaced lines that travel back with the history), `waveform(x, channel)` and `artwork(uv)` (transparent black until artwork arrives; `u_artwork_ready` is 1 once it has). An optional Shadertoy compatibility prelude provides `iTime`, `iResolution`, `iChannel0` etc.
- **Feedback**: previous-frame texture plus per-vertex or per-pixel warp.
- **Shapes and lines**: SDF capsules, circles, boxes, polylines; waveform and spectrum lines. Circles and boxes may be filled with the artwork (`fill: "artwork"`, format 1.4), tinted by their colour and turned by their `angle`.
- **Simulation**: point chains and springs (Verlet) solved by the engine on a fixed timestep. Presets set bounded forces and constraints; timestep, iterations and limits remain engine-owned.
- **Particles**: emitters with bounded counts; per-particle expressions.
- **Text**: engine-rendered labels fed from typed metadata inputs (never markup). A bundled open-licence default font; presets may also name system fonts, falling back to the default.

### 5.3 Expression language
- Maths only: no loops, recursion, I/O or JavaScript.
- Value types: float, `vec2`, `vec3`, colour, with swizzles.
- Structured passes: `init`, `frame`, and per-element passes (per segment, per point, per particle).
- Named persistent state per pass scope; defined evaluation order and reset rules.
- Inputs: `audio.*`, `beat.*`, `stream.*`, `time.*`, `palette.*` (artwork colours after a contrast guard that keeps a minimum contrast between foreground and background roles), `track.*` (numeric only), `artwork.ready` (1 while artwork is shown), `params.*`, element inputs (e.g. `seg.t`; a chain's `<id>.tip` and `<id>.hands` give x, y and heading of each body's end and of each branch's end).
- Helpers: `clamp`, `lerp`, `smoothstep`, `ease*`, `noise`, `hsv`, seeded `rand`, lazy `if()`.
- Executed by a bounded AST interpreter with a per-frame work budget and a maximum AST size/depth.
- Non-finite results fall back to defined defaults; writable physical values are clamped; diagnostics are rate-limited.
- Exceeding the budget disables the preset and restores the last working one.

### 5.4 Shader safety
- Bundled shaders are always enabled.
- Imported shaders require a server setting (feature flag); off by default.
- Shaders are compiled and linked before activation; failures keep the last working preset and report line-numbered diagnostics.
- On WebGL context loss, GPU resources are rebuilt, the offending preset is quarantined, and a bundled preset starts.

### 5.5 Legacy MilkDrop
- Butterchurn is bundled as a `milkdrop` scene type behind a feature flag, rendering Butterchurn presets as a whole preset (not composable with Physualizer layers).
- No MilkDrop presets are bundled; users import their own.

### 5.6 Performance
- Fixed-timestep simulation with capped catch-up; render interpolation.
- Capped device pixel ratio and adaptive internal resolution scaling under load.
- Engine-wide fixed limits on simulation points, particles, expression AST size and shader count.
- Target: 60 fps on desktop. Tablet targets **[on hold]** until reference devices are available.
- Rendering suspends when the page is hidden; on return, clocks resync and simulation does not fast-forward.

## 6. Presets

### 6.1 Format
- JSON files named `*.physualizer.json`, with `"format": 1`.
- Minor format versions stay compatible; major versions ship automatic migrations. Unknown required capabilities are rejected before activation; the original import is preserved.
- Sections: metadata (name, author, licence, intensity tag), `params` declarations, layers, scene elements, expressions, shaders.
- `params`: typed user-tweakable parameters (number with range, colour, boolean, choice), shown as controls.
- Bodies/guys are arrays so presets can contain more than one simulated body.
- A chain body whose points all have alpha 0 is not simulated or drawn; it resumes from where it stopped once any point is visible again. Shapes with alpha 0 are not drawn.
- Chains may declare a `pressure` model (format 1.3) for inflated fabric tubes. Air from a blower at each body's root fills the chain's tree segment by segment; a joint bent away from its rest angle by more than `kink` × the pressure below it chokes the flow above (down to the `leak` fraction). While the flow is choked, pressure below rises by up to `surge` × the blower air, building and releasing over `hold` seconds, and the pressure difference across the kink pushes it straight. Pressure never exceeds the pressure upstream. It gives each point an upward `lift` (saturating above full pressure), adds `stiffness` × pressure to the bend constraints of open joints, and pushes each free end back along its tube with `thrust` × pressure² (the exit jet). `fill` and `vent` are the rates (per second) at which segments fill and empty. No joint bends more than `fold` from rest, and non-neighbouring points keep their radii apart, so the tube cannot pass through itself. Fields and ranges: `lift` 0–50, `stiffness` 0–1, `kink` 0.05–π, `leak` 0–1, `fill` and `vent` 0.1–120, `surge` 0–4, `hold` 0.01–10, `thrust` 0–50, `fold` 0.1–π; all optional. A pressure chain adds the per-point output `<id>.air` (blower air 0–4, default 1, read at each body's first point) and the per-point input `<id>.flow` (the pressure at that point). The model runs inside the fixed simulation step.

### 6.2 Storage and sharing
- Bundled starter pack: presets in the Physualizer format, including a physics-driven air dancer and MilkDrop-style presets.
- User presets stored on the MA server and shared by all displays.
- Any MA user can add presets and edit or delete their own; admins manage all presets. Bundled presets are read-only.
- Favourites are per MA user. Switching and sync settings are per display.
- File import and export.

### 6.3 Switching
- Manual selection; timer (random or favourites); on track change; on downbeat with a minimum interval.
- Transitions crossfade the rendered output over 1–2 s.

### 6.4 Authoring
- **Customizer**: controls for a preset's declared `params`, live preview, "Save as".
- **Studio** (desktop browsers only; hidden on small screens): expression and shader editors with live diagnostics, test audio loops that can be played aloud (`studio_listen`) and manual audio-input sliders, preview against live MA audio.

## 7. Display

- Fullscreen page with an auto-hiding HUD (pointer, tap or key), keyboard shortcuts, swipe to change presets.
- Kiosk URL parameters: `player`, `kiosk`, `preset`.
- Embed mode (`embed=1`): compact, transparent background, no HUD, for Home Assistant dashboard cards.
- The `debug_hud` flag shows feed, sync and audio diagnostics plus per-frame render time on the CPU and, where `EXT_disjoint_timer_query_webgl2` is available, on the GPU, for profiling on target devices.
- Without WebGL2: a static fallback and a compatibility message.

### 7.1 Accessibility
- Safe Mode, on by default when `prefers-reduced-motion` is set: only bundled presets (which we vet), WCAG 2.x three-flashes limits, no strobe or camera shake.
- Presets carry intensity tags (`chill`, `energetic`, `high-flash`).
- Pause and keyboard controls always available.

## 8. Feature flags

Central runtime registry, configured in the plugin settings with URL overrides for development. Flags declare dependencies. Flags never bypass validation or resource limits.

Initial flags: `imported_shaders`, `legacy_milkdrop`, `particles`, `text_labels`, `spectrogram`, `beat_estimation`, `server_features`, `studio`, `embed_mode`, `ingress`, `frame_feed`.

## 9. Failure handling

| Situation | Behaviour |
|---|---|
| Silence / pause / stream end | Audio forces decay to the preset's idle state; `stream.state` reflects it. No beats are manufactured. |
| Source without visualizer data | `stream.state = "no_audio"`; HUD shows the source status. |
| Relay disconnect / missing plugin | Stop consuming stale audio; retry with exponential backoff and jitter; show status. |
| Auth failure | Stop retrying until credentials change; prompt. |
| Clock drift / server restart | Periodic resync; slew small drift; reset on discontinuity. |
| Player switch / seek / clear | Invalidate scheduled data by stream generation; reset envelopes. |
| Shader compile/link failure | Keep last working preset; show diagnostics; no retry loop. |
| GPU hang / context loss | Rebuild resources, quarantine preset, start a bundled preset. |
| Newer format / unknown capability | Reject before activation with a clear message; keep the original file. |
| NaN / overflow in expressions | Defined fallback values, clamping, rate-limited diagnostics; reset unstable simulation. |
| Expression budget exceeded | Disable preset; restore last working preset. |
| Storage failure | Report unsaved changes; offer export; never report a false success. |
| Protocol version mismatch | Explain supported versions; do not render stale data. |
| Missing artwork / metadata / downbeats | Documented defaults; rendering continues. |
| Hidden tab / sleep / resize | Suspend; resync on return; resize or clear feedback buffers. |

## 10. Testing (release gate)

- Audio feed protocol fixture tests, including version changes.
- Parser and expression adversarial tests (NaN, budgets, depth limits).
- Simulation stability tests (fixed timestep, extreme inputs, NaN recovery).
- Preset import and limit tests.
- Soak and sync checks on reference devices **[on hold]** until devices are available.

## 11. Licence

Apache-2.0. Bundled presets, shaders and fonts carry explicit licences and attribution.
