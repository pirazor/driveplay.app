# DrivePlay Media Proxy

Backend for the in-car media app. It does what a static frontend can't: fetch
live-TV streams and YouTube media on the app's behalf and hand them back with
CORS, so the in-car player can download and decode the bytes itself.

## Endpoints

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/health` | `{ ok, youtube, youtubeEgress, youtubeRegions, regionalEgress, version, commit }` |
| GET | `/api/channels` | Channel catalog with live health (`up` / `down` / `unknown`) |
| GET | `/api/track/proxy?url=<playlist or segment>[&tail=<s>]` | HLS proxy: playlists are rewritten to route back through here; segments/keys stream through with range support. `tail` cuts a live playlist to its newest segments. |
| GET | `/api/youtube/search?q=…&limit=…` | YouTube search |
| GET | `/api/youtube/suggest?q=…` | Search suggestions |
| GET | `/api/youtube/resolve?id=<id>&h=720&fps=30` | Stream URLs for a video (H.264 video + AAC audio, muxed fallback, or HLS for live). `&fresh=1` extracts again instead of answering from memory (the player recovering from URLs that stopped working) |
| GET | `/api/youtube/channel?id=@handle` | A channel's videos: live broadcasts first, then latest uploads and past broadcasts |
| GET | `/api/youtube/live?channel=@handle&h=720&fps=30` | A YouTube channel as a TV channel: stream URLs (same shape as `resolve`) for what it is broadcasting now, or its latest finished broadcast when off air |
| GET | `/api/youtube/proxy?url=<googlevideo url>` | YouTube media passthrough (range-aware, fetched upstream in bounded chunks) |

## Layout

| File | What it does |
|------|--------------|
| `src/index.js` | Express app, CORS, routes |
| `src/hlsProxy.js` | HLS proxy + stream health probe |
| `src/playlist.js` | Live-playlist trimming (`tail`) |
| `src/channels.js`, `src/channels.json` | Catalog and the background health sweep |
| `src/youtube.js` | Search / suggest / resolve (yt-dlp) / media proxy |
| `src/http.js` | Keep-alive upstream client, optional regional egress with auto-fallback |
| `src/security.js` | SSRF guard (public http(s) hosts only) |
| `deploy/supervise.sh` | Runs the server from `main` and switches to new pushes |

`src/channels.json` is the same file as the frontend's `src/data/channels.json`;
the app shows its bundled copy instantly and then swaps in `/api/channels`.

### YouTube channels in the catalog

An entry with `"youtube": "@handle"` is a YouTube channel shown as a Live TV
tile (CazéTV is the first). Its `url` is not fetched; the app plays it through
`/api/youtube/live`, and `/api/channels` adds `live` (on air now) to it.
`"region": "br"` names the country whose YouTube the channel belongs to — see
"Country-only broadcasts" below.

## Run locally

```bash
cd server
npm install
npm start            # Node 22+; http://localhost:8787/health
```

YouTube resolve needs `yt-dlp` on the PATH. Point the frontend at a local
server from the browser console: `localStorage.setItem('mediaApiBase','http://localhost:8787')`.

## Deploy

`deploy/docker-compose.traefik.yml` is the production file (Hostinger VPS,
behind the n8n template's Traefik). It runs two containers:

- `media-proxy` — `node:22-slim`; runs `server/` from this repo's `main` and keeps following it.
- `pot` — the bgutil PO-token provider yt-dlp uses for YouTube.
- `warp` — the YouTube egress.

To ship a backend change: push to `main`. `deploy/supervise.sh` runs inside
the container, asks GitHub every two minutes where `main` is, and when
`server/` has changed it installs the new code next to the running one, starts
it once on a spare port to prove it boots, and switches (about a second of
downtime). A release that fails to install or boot is skipped and the running
one stays up; a push that does not touch `server/` does nothing. `/health`
reports the `commit` being served, and the container log records every switch.

Only a change to the compose file (an environment variable, an image) needs
the project redeployed by hand. A `Dockerfile` is also provided for hosts that
build images.

Configuration is by environment variable — see `.env.example`.

## Limits worth knowing

- **Geo-blocked channels.** Requests leave from this server's IP. Broadcasters
  that only serve their own country answer 403; set `UPSTREAM_PROXY` to an
  egress in that country and those hosts are retried through it automatically.
- **YouTube from a datacenter IP.** YouTube sometimes answers "sign in to
  confirm you're not a bot". That wall is on the server's address (IPv4 and
  IPv6 alike) and no player client or PO token gets past it. Two ways out:
  give YouTube a different egress with `YT_PROXY` (an HTTP proxy used for
  extraction and for the media URLs signed for that address — the compose file
  runs a Cloudflare WARP sidecar for this, which is what the live deployment
  uses), or supply cookies from a throwaway account (`YT_COOKIES_B64` in the compose file). `/health`
  shows `youtubeEgress`. `/api/youtube/resolve` reports the reason as
  `{ error, code }` with `code` one of `bot_check`, `restricted`,
  `unavailable`, `timeout`, `extract_failed`.
- **Country-only broadcasts.** YouTube hides a channel's home-country-only
  broadcasts (most of CazéTV's big rights) from every other country, in the
  listing as well as in playback, and it goes by where the request leaves
  from. Set `YT_PROXY_BR` (any `YT_PROXY_<CC>`) to an HTTP proxy that exits in
  that country and channels marked `"region": "br"` are listed, extracted and
  streamed through it; a video another exit reports as country-blocked is
  retried through it as well. Without it those channels use the normal exit
  and show only their worldwide broadcasts. WARP does not help here: it exits
  in the server's own country.
- **SSRF.** Only public http(s) hosts are fetched (`src/security.js`).
