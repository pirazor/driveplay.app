# DrivePlay

In-car media streaming — **Live TV + YouTube** for passengers, built for Tesla
and other infotainment browsers.

- **Frontend:** Vite + React + TypeScript + Tailwind, static.
- **Backend:** `server/` — a Node media proxy (HLS proxy, channel health,
  YouTube). See [`server/README.md`](server/README.md).

## How playback works in the car

A car browser restricts the `<video>` element, so the default player does not
use one. Like sefirox.com's unified player, it downloads the stream itself and
draws it:

```
proxy ──► hlsLoader ──► mediabunny demux ──► WebCodecs ──► <canvas>
          (read-ahead)                   └─► Web Audio ──► speakers
```

| File (`src/player`) | Role |
|---------------------|------|
| `CanvasEngine.ts` | The in-car engine: decode to canvas, Web Audio clock as master, freeze-and-resume buffering, self-healing restarts, adaptive quality |
| `hlsLoader.ts` | The demuxer's `fetch`: downloads each segment once, keeps ~20 s ahead of the decoder, polls live playlists, measures network speed |
| `hlsPlaylist.ts` | Master-playlist reading, variant choice, live-playlist trimming |
| `HlsEngine.ts` | Compatibility engine: hls.js / native `<video>` |
| `MediaPlayer.tsx` | Player UI: resolves the item, runs the engine, touch controls, channel zapping, media keys |
| `proxyClient.ts` | Backend API client |

Live channels start in about a second: the app reads the master playlist,
picks one variant for the display profile and measured network speed, and asks
the proxy for only the newest segments of the live playlist.

## Screens

```
/           Live TV   – channel grid, groups, favourites, recents
/youtube    YouTube   – search, suggestions, one-tap topics, watch-again
/settings   Settings  – display profile, max quality, player, server status
```

The layout is sized for Tesla's half-height browser window (roughly 800–1200 ×
330–460 CSS px): a slim icon rail, no header, rem-based tiles on a fluid root
font size. Every control is a `Pressable` (fires on `touchend`, suppresses the
ghost click).

## Develop

```bash
npm install
npm run dev          # http://localhost:5173
npm run build        # -> dist/
npm run typecheck
npm run lint
```

The app talks to the production backend by default. To use another one, set
`VITE_MEDIA_API_BASE` at build time or, at runtime,
`localStorage.setItem('mediaApiBase','http://localhost:8787')`.

## Deploy

**Frontend** — build and serve `dist/`. `public/.htaccess` provides the SPA
fallback on Apache hosts.

**Backend** — `server/deploy/docker-compose.traefik.yml` on a VPS; see
[`server/README.md`](server/README.md).

## Content scope and safety

Free, publicly broadcast TV channels and YouTube. Watching video while driving
is dangerous and may be illegal — this app is for passengers. The safety
building blocks (`HoldToConfirmButton`, `SafetyGate`, `SafetyContext`,
`useVehicleMotion`) are in the tree but not wired in yet.
