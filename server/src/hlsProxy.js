import { once } from 'node:events';
import { config } from './config.js';
import { assertSafeUrl, HttpError } from './security.js';
import { upstreamFetch, abortOnClose } from './http.js';
import { trimLivePlaylist } from './playlist.js';

/**
 * HLS / live-TV proxy. Mirrors sefirox.com's `/api/track/proxy`:
 *   GET /api/track/proxy?url=<m3u8 or segment>[&tail=<seconds>]
 *
 * - Playlists are fetched and every variant / segment / key / init-map URI is
 *   rewritten to point back through this proxy. That defeats CORS (the in-car
 *   player fetches and decodes segments itself, so it needs readable bytes) and
 *   lets every channel play, not just CORS-enabled CDNs.
 * - Segments / keys / init maps are streamed through with range support.
 * - `tail=<seconds>` cuts live media playlists to their newest segments (see
 *   playlist.js); on a master playlist it is passed on to the variants.
 *
 * Playlists are detected by content, not just by URL: plenty of broadcasters
 * serve playlists from URLs that don't end in `.m3u8`.
 */

const looksLikePlaylist = (u) => /\.m3u8?(\?|#|&|$)/i.test(u);
const PLAYLIST_MAGIC = '#EXTM3U';
const EXPOSED = 'Content-Length, Content-Range, Accept-Ranges, Content-Type';

function proxify(absUrl, suffix = '') {
  return `/api/track/proxy?url=${encodeURIComponent(absUrl)}${suffix}`;
}

function resolveUri(uri, baseUrl) {
  try {
    const abs = new URL(uri, baseUrl);
    if (abs.protocol !== 'http:' && abs.protocol !== 'https:') return null;
    return abs.toString();
  } catch {
    return null;
  }
}

/**
 * Rewrite playlist URIs (relative or absolute) to proxied, root-relative URLs.
 * Players resolve these against the playlist URL, which is already on this
 * proxy's origin — so nested playlists and segments all route back here.
 */
export function rewritePlaylist(text, baseUrl, tail = 0) {
  // In a master playlist every URI is another playlist: hand `tail` down to it.
  const suffix = tail > 0 && text.includes('#EXT-X-STREAM-INF') ? `&tail=${tail}` : '';
  return text
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (trimmed === '') return line;
      if (trimmed.startsWith('#')) {
        // URI="..." attributes (EXT-X-KEY, EXT-X-MEDIA, EXT-X-MAP, I-FRAME…).
        return line.replace(/URI="([^"]+)"/g, (m, uri) => {
          const abs = resolveUri(uri, baseUrl);
          return abs ? `URI="${proxify(abs, suffix)}"` : m;
        });
      }
      const abs = resolveUri(trimmed, baseUrl);
      return abs ? proxify(abs, suffix) : line;
    })
    .join('\n');
}

async function pump(reader, res) {
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!res.write(value)) await once(res, 'drain');
  }
  res.end();
}

const isYouTubeMedia = (url) => /(^|\.)(googlevideo|youtube)\.com$/i.test(url.hostname);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A dropped connection or a 5xx is retried a couple of times before the
 * player hears about it. So is a 403 from YouTube, which flaps for a few
 * seconds through the egress proxy; a broadcaster's 403 is a geo-block and
 * answers at once.
 */
async function fetchWithRetry(target, opts, attempts = 3) {
  for (let i = 1; ; i++) {
    let upstream;
    try {
      upstream = await upstreamFetch(target.toString(), opts);
    } catch (e) {
      if (i >= attempts || opts.signal.aborted) throw e;
      await sleep(400 * i);
      continue;
    }
    const passing = upstream.status >= 500 || (upstream.status === 403 && isYouTubeMedia(target));
    if (!passing || i >= attempts || opts.signal.aborted) return upstream;
    upstream.body?.cancel().catch(() => {});
    await sleep(400 * i);
  }
}

export async function handleHlsProxy(req, res) {
  const raw = req.query.url;
  if (typeof raw !== 'string' || !raw) throw new HttpError(400, 'Missing url');
  const target = await assertSafeUrl(raw);

  // Playlists are always fetched whole (they get rewritten); only media bytes are ranged.
  const headers = {};
  if (req.headers.range && !looksLikePlaylist(target.toString())) headers.Range = req.headers.range;

  const signal = abortOnClose(res);
  const upstream = await fetchWithRetry(target, {
    headers,
    signal,
    region: req.query.via === 'region',
  });

  res.set('Access-Control-Expose-Headers', EXPOSED);

  if (!upstream.ok && upstream.status !== 206) {
    upstream.body?.cancel().catch(() => {});
    res.status(upstream.status).json({ error: `Upstream responded ${upstream.status}` });
    return;
  }

  const finalUrl = upstream.url || target.toString();
  const contentType = upstream.headers.get('content-type') ?? '';
  const tail = Math.min(Math.max(Number(req.query.tail) || 0, 0), 600);
  const sendPlaylist = (text) => {
    const trimmed = tail > 0 ? trimLivePlaylist(text, tail) : text;
    const body = Buffer.from(rewritePlaylist(trimmed, finalUrl, tail), 'utf8');
    res.set('Content-Type', 'application/vnd.apple.mpegurl');
    res.set('Cache-Control', `public, max-age=${config.playlistCacheSeconds}`);
    res.set('Accept-Ranges', 'bytes');
    // The in-page demuxer reads everything with Range requests, playlists included.
    const m = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range ?? ''));
    if (m && Number(m[1]) < body.length) {
      const start = Number(m[1]);
      const end = m[2] === '' ? body.length - 1 : Math.min(Number(m[2]), body.length - 1);
      res.status(206);
      res.set('Content-Range', `bytes ${start}-${end}/${body.length}`);
      res.end(body.subarray(start, end + 1));
      return;
    }
    res.status(200).end(body);
  };

  if (/mpegurl/i.test(contentType) || looksLikePlaylist(finalUrl)) {
    const text = await upstream.text();
    if (text.trimStart().startsWith(PLAYLIST_MAGIC)) return sendPlaylist(text);
    res.status(upstream.status).type(contentType || 'text/plain').send(text);
    return;
  }

  // Binary passthrough (segments, keys, init maps) — but sniff the first chunk
  // for a playlist served under a non-playlist URL / content type.
  const reader = upstream.body?.getReader();
  if (!reader) {
    res.status(upstream.status).end();
    return;
  }
  const first = await reader.read();
  const head = first.value ? Buffer.from(first.value) : Buffer.alloc(0);

  if (upstream.status === 200 && head.subarray(0, 64).toString('latin1').trimStart().startsWith(PLAYLIST_MAGIC)) {
    const chunks = [head];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(Buffer.from(value));
    }
    return sendPlaylist(Buffer.concat(chunks).toString('utf8'));
  }

  res.status(upstream.status);
  for (const h of ['content-type', 'content-length', 'accept-ranges', 'content-range']) {
    const v = upstream.headers.get(h);
    if (v) res.set(h, v);
  }
  res.set('Cache-Control', 'public, max-age=30');
  if (head.length) res.write(head);
  if (first.done) {
    res.end();
    return;
  }
  try {
    await pump(reader, res);
  } catch {
    res.destroy();
  }
}

/**
 * Health-probe a stream the way a player would: playlist → (variant) → first
 * bytes of a media segment. Returns 'up' or a short failure reason.
 */
export async function probeStream(url, timeoutMs = 9000) {
  const signal = AbortSignal.timeout(timeoutMs);
  let current = url;
  for (let depth = 0; depth < 3; depth++) {
    await assertSafeUrl(current);
    const res = await upstreamFetch(current, { signal, headers: depth === 2 ? { Range: 'bytes=0-2047' } : {} });
    if (!res.ok && res.status !== 206) {
      res.body?.cancel().catch(() => {});
      return `http-${res.status}`;
    }
    const reader = res.body?.getReader();
    if (!reader) return 'empty';
    const { value } = await reader.read();
    const head = value ? Buffer.from(value) : Buffer.alloc(0);
    if (!head.subarray(0, 64).toString('latin1').trimStart().startsWith(PLAYLIST_MAGIC)) {
      reader.cancel().catch(() => {});
      return head.length > 0 ? 'up' : 'empty';
    }
    const chunks = [head];
    for (;;) {
      const { done, value: v } = await reader.read();
      if (done) break;
      chunks.push(Buffer.from(v));
    }
    const base = res.url || current;
    const lines = Buffer.concat(chunks).toString('utf8').split(/\r?\n/).map((l) => l.trim());
    // Master playlist: follow the first variant. Media playlist: newest segment.
    const uris = lines.filter((l) => l && !l.startsWith('#'));
    if (uris.length === 0) return 'no-segments';
    const isMaster = lines.some((l) => l.startsWith('#EXT-X-STREAM-INF'));
    const next = resolveUri(isMaster ? uris[0] : uris[uris.length - 1], base);
    if (!next) return 'bad-uri';
    current = next;
  }
  return 'up';
}
