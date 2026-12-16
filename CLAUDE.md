# CLAUDE.md

Guidance for Claude Code when working in this repository.

## What this is

DrivePlay — an in-car media app (Live TV + YouTube) for Tesla / infotainment
browsers. It deliberately replicates the media infrastructure of sefirox.com:
video is fetched through our own proxy, decoded with WebCodecs and drawn on a
`<canvas>`, because the car's browser restricts the `<video>` element.

Two parts:

- **Frontend** (repo root): Vite + React 18 + TypeScript + Tailwind 3,
  react-router v7, mediabunny (demux/decode), hls.js (fallback only).
- **Backend** (`server/`): Node 22 + Express media proxy, plain JavaScript (ESM).

## Commands

```bash
npm run dev         # Vite dev server
npm run build       # production build -> dist/ (does NOT typecheck)
npm run typecheck   # tsc --noEmit -p tsconfig.app.json  — run this before committing
npm run lint

cd server && npm start    # backend on :8787 (PORT=… to change)
```

There are no automated tests. Verify player changes by actually playing a
channel in a browser: in dev, `window.__engine.stats()` reports the pipeline
state (clock, frame queue, audio lead, drops, read-ahead) and
`window.__player.play(item)` starts playback from a script. Point the app at a
local backend with `localStorage.setItem('mediaApiBase','http://localhost:8787')`.

## Frontend architecture

- `src/App.tsx` — routes (`/` Live TV, `/youtube`, `/settings`) inside
  `CarShell`, plus `PlayerOverlay`, which shows `MediaPlayer` whenever
  `PlayerContext.current` is set. The player is an overlay, not a route.
- `src/state/PlayerContext.tsx` — `{ current, queue, play(item, queue?), step(±1), stop() }`.
  Screens call `play()` immediately on tap; the player resolves the stream
  itself so the tap always gets instant feedback.
- `src/player/engine.ts` — the `PlaybackEngine` interface and events
  (`loading | playing | paused | waiting | blocked | time | ended | error`).
- `src/player/CanvasEngine.ts` — the in-car engine. Web Audio's clock is the
  master timeline; pause and rebuffer are `audioContext.suspend()`. Frames are
  painted from a small queue on rAF, late frames dropped. Recovers by
  restarting (live edge or same position, or the seek target if it failed
  before the first frame), then software decoding; quality
  steps down on decoder overload, slow network or repeated rebuffering and
  back up after a healthy minute.
- `src/player/MediaPlayer.tsx` — when an engine gives up, or resolving fails
  with anything but a permanent code (`off_air`, `geo_blocked`, `restricted`,
  `unavailable`, other 4xx, undecodable), it re-resolves with `fresh=1` and
  resumes at the last position, showing "Reconnecting…": ~1.5 min of
  attempts for YouTube (time offline doesn't count), one for broadcast
  channels, before the error panel.
- `src/player/retryFetch.ts` — every media fetch retries 403/429/5xx and
  dropped connections a few times (mediabunny treats any non-2xx as fatal).
- `src/player/hlsLoader.ts` — passed to mediabunny as `fetchFn`. Whole-segment
  cache that answers range requests as bytes arrive, sequential read-ahead,
  live playlist polling, throughput estimate (`network`). Trims live playlists
  (`trimLivePlaylist`) when the engine opened a single media playlist.
- `src/player/hlsPlaylist.ts` — `readPlaylist`, `chooseVariant`,
  `parseMediaPlaylist`, `trimLivePlaylist`. The trim function has a twin in
  `server/src/playlist.js`; change both together.
- `src/player/HlsEngine.ts` — `<video>` fallback (hls.js or native).
- `src/lib/settings.ts` — persisted settings and `resolveProfile()` →
  `RenderProfile { maxHeight, canvasMaxHeight, maxFps, fastCanvas }`
  (`tesla` 720p/30, `tesla-lite` 480p/25, `standard` 1080p). Tesla is detected
  by `/Tesla|QtCarBrowser/` in the UA.
- `src/lib/store.ts` — tiny localStorage-backed store with `use()` hook;
  `library.ts` builds favourites / recents on it.
- `src/components/Pressable.tsx` — use this for every tappable control. It
  fires on `touchend` (the car's touchscreen delays/drops synthetic clicks) and
  suppresses the ghost click.

### UI rules

The target is Tesla's **half-height** browser window: roughly 800–1200 × 330–460
CSS px, with the browser's own zoom making everything larger than on a desktop.
So: size in `rem` (root font size is fluid, see `src/index.css`), keep the
chrome minimal (slim rail, no header), never let rows wrap or text overlap —
use single scrolling rows (`Chips`) and `truncate` / `clamp-2`. Check any layout
change at about 800×330, 1180×460 and 1180×919.

## Backend architecture

See `server/README.md` for endpoints. Key points:

- `hlsProxy.js` rewrites playlist URIs to route back through
  `/api/track/proxy`, detects playlists by content, supports Range on
  playlists and `tail=<seconds>`.
- `channels.js` sweeps every channel in the background and serves
  `/api/channels` with `status`.
- `youtube.js` resolves with yt-dlp (`--js-runtimes node`, optional PO-token
  provider, cookies and proxy) and returns `{ error, code }` on failure.
  `/api/youtube/channel` lists a channel's videos and `/api/youtube/live`
  plays a channel like a TV channel (live now, else its latest broadcast).
- A catalog entry with `"youtube": "@handle"` (CazéTV) is such a channel: its
  `url` is never fetched, the player calls `resolveYouTubeChannel`. `"region"`
  selects a country exit (`YT_PROXY_BR`) when one is configured; media
  requests follow the exit that signed their URL (`rememberYouTubeExit`).
- `youtube.js`'s media proxy retries a failed 2 MB chunk (403/429/5xx, a
  reset) and resumes at the byte it broke off at; `hlsProxy.js` retries 5xx
  and YouTube 403s. `fresh=1` on `/resolve` and `/live` bypasses the URL cache.
- `http.js` — all upstream fetches; retries through `UPSTREAM_PROXY` for hosts
  that answer 401/403/451.

`server/src/channels.json` and `src/data/channels.json` are the same catalog
(sefirox's channel list plus our own YouTube channels); keep them identical.

## Deployment

- **Frontend** is hosted on Hostinger at https://driveplay.app. Ship by pushing
  to `main` on GitHub (`git push origin HEAD:main` from the local
  `driveplay-app` branch).
- **Backend** runs on a Hostinger VPS at
  https://media.srv1473374.hstgr.cloud as the Docker project `driveplay-proxy`
  (`server/deploy/docker-compose.traefik.yml`). It follows `main` by itself:
  `server/deploy/supervise.sh` checks GitHub every two minutes and, when
  `server/` has changed, installs the new code, proves it boots on a spare
  port, then switches (a release that fails keeps the old one running). So
  shipping the backend is also just a push to `main`; `/health` shows the
  running `commit`. Only a change to the compose file itself (environment
  variables, images) needs the project redeployed with the Hostinger MCP tool
  (`vps_docker_create` with the same project name; VM 1473374 — the connector
  must be signed in to the VPS account, not the website one).

## Things to keep in mind

- No paid proxy is in use. Channels that geo-block the VPS show as offline.
- YouTube sees the server in the US, so CazéTV shows only its worldwide
  broadcasts; the Brazil-only ones need `YT_PROXY_BR` (a proxy exiting in
  Brazil). Do not ask yt-dlp for translated listings (`youtube:lang=…`): it
  loses `live_status` and view counts.
- YouTube extraction from a datacenter IP can hit the bot check; cookies, if
  ever used, must come from a throwaway account and go in `YT_COOKIES_B64` only.
- `HoldToConfirmButton`, `SafetyGate`, `SafetyContext`, `useVehicleMotion` are
  intentionally unwired safety building blocks — do not delete them.
