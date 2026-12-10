import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { config } from './config.js';
import { assertSafeUrl, HttpError } from './security.js';
import { upstreamFetch, abortOnClose, youtubeProxyUrl } from './http.js';
import { installYouTubeRuntime } from './youtubeRuntime.js';

/**
 * YouTube subsystem.
 *
 *  - SEARCH / SUGGEST: youtubei.js (InnerTube), with a yt-dlp fallback.
 *  - RESOLVE: yt-dlp (with a JS runtime for YouTube's challenges, and an
 *    optional PO-token provider / cookies / regional proxy). Returns stream
 *    URLs shaped for the in-car canvas player: an H.264 video-only stream
 *    capped to the requested height + an AAC audio stream, a muxed 360p
 *    fallback, or an HLS playlist for live broadcasts.
 *  - PROXY: range-aware passthrough of the resolved googlevideo media (those
 *    URLs are bound to this server's IP, and need CORS to be decoded in-page).
 */

const EXPOSED = 'Content-Length, Content-Range, Accept-Ranges, Content-Type';

let innertubePromise = null;
async function getYouTube() {
  if (!innertubePromise) {
    installYouTubeRuntime();
    innertubePromise = import('youtubei.js')
      .then(({ Innertube }) => Innertube.create({ retrieve_player: false }))
      .catch((e) => {
        innertubePromise = null;
        throw e;
      });
  }
  return innertubePromise;
}

function videoIdFromInput(input) {
  if (/^[\w-]{11}$/.test(input)) return input;
  try {
    const u = new URL(input);
    const v = u.searchParams.get('v');
    if (v && /^[\w-]{11}$/.test(v)) return v;
    const last = u.pathname.split('/').filter(Boolean).pop() ?? '';
    return /^[\w-]{11}$/.test(last) ? last : null;
  } catch {
    return null;
  }
}

function baseUrlFromReq(req) {
  return config.publicUrl || `${req.protocol}://${req.get('host')}`;
}

/** Run yt-dlp and return stdout, rejecting with stderr text on failure. */
function ytdlp(args, timeoutMs = 45_000) {
  return new Promise((resolve, reject) => {
    const child = spawn('yt-dlp', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('yt-dlp timed out'));
    }, timeoutMs);
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(new Error(err.trim() || `yt-dlp exited ${code}`));
    });
  });
}

function commonArgs() {
  const args = ['--no-warnings', '--no-playlist', '--socket-timeout', '15'];
  if (config.ytJsRuntime) args.push('--js-runtimes', config.ytJsRuntime);
  if (config.potBaseUrl) {
    args.push('--extractor-args', `youtubepot-bgutilhttp:base_url=${config.potBaseUrl}`);
  }
  if (existsSync(config.cookiesFile)) args.push('--cookies', config.cookiesFile);
  if (youtubeProxyUrl) args.push('--proxy', youtubeProxyUrl);
  return args;
}

/* ------------------------------------------------------------------ extract */

const META_TTL = 25 * 60_000;
const LIVE_TTL = 3 * 60_000;
const metaCache = new Map(); // videoId -> { at, meta }
const inflight = new Map(); // videoId -> Promise<meta>
const FAIL_TTL = 60_000;

/**
 * Stream URLs answer 403 for the first seconds after extraction (measured:
 * 1–3 s), then work. Until this moment a 403 from googlevideo is retried
 * instead of being handed to the player.
 */
let settlingUntil = 0;
const SETTLE_MS = 10_000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const failCache = new Map(); // videoId -> { at, error }

/** YouTube refusing this address outright: no other client set will get through. */
const isBotWall = (err) => /not a bot|Sign in to confirm/i.test(err?.message ?? '');

/**
 * Client sets to try in order. The first is yt-dlp's default (or YTDLP_CLIENTS);
 * the second sticks to clients that don't need a PO token, which sometimes get
 * through when the default set is bot-walled.
 */
function clientAttempts() {
  const first = config.ytClients;
  return [first, 'android_vr,web_embedded,tv'].filter((c, i, a) => a.indexOf(c) === i);
}

async function extractMeta(videoId) {
  const cached = metaCache.get(videoId);
  if (cached && Date.now() - cached.at < (cached.meta.is_live ? LIVE_TTL : META_TTL)) {
    return cached.meta;
  }
  const failed = failCache.get(videoId);
  if (failed && Date.now() - failed.at < FAIL_TTL) throw failed.error;
  if (inflight.has(videoId)) return inflight.get(videoId);

  const run = (async () => {
    const watch = `https://www.youtube.com/watch?v=${videoId}`;
    let lastError;
    const began = Date.now();
    for (const clients of clientAttempts()) {
      const args = ['-J', ...commonArgs()];
      if (clients) args.push('--extractor-args', `youtube:player_client=${clients}`);
      args.push(watch);
      try {
        const meta = JSON.parse(await ytdlp(args));
        if (Array.isArray(meta.formats) && meta.formats.some((f) => f.url)) {
          metaCache.set(videoId, { at: Date.now(), meta });
          settlingUntil = Date.now() + SETTLE_MS;
          const took = Date.now() - began;
          if (took > 8000) console.warn(`youtube: slow extraction of ${videoId} (${took} ms)`);
          if (metaCache.size > 200) metaCache.delete(metaCache.keys().next().value);
          return meta;
        }
        lastError = new Error('No playable formats returned');
      } catch (e) {
        lastError = e;
        if (isBotWall(e)) break;
      }
    }
    console.warn(`youtube: extraction of ${videoId} failed after ${Date.now() - began} ms: ${String(lastError?.message).slice(0, 160)}`);
    failCache.set(videoId, { at: Date.now(), error: lastError });
    if (failCache.size > 200) failCache.delete(failCache.keys().next().value);
    throw lastError;
  })();

  inflight.set(videoId, run);
  try {
    return await run;
  } finally {
    inflight.delete(videoId);
  }
}

function describeFailure(err) {
  const msg = err instanceof Error ? err.message : String(err);
  if (/not a bot|Sign in to confirm/i.test(msg)) {
    return {
      code: 'bot_check',
      message: 'YouTube is asking this server to sign in (bot check). Try again, or try another video.',
    };
  }
  if (/private video|members-only|age-restricted|confirm your age/i.test(msg)) {
    return { code: 'restricted', message: 'This video is private or age-restricted.' };
  }
  if (/not available|unavailable|removed|terminated/i.test(msg)) {
    return { code: 'unavailable', message: 'This video is unavailable.' };
  }
  if (/timed out/i.test(msg)) return { code: 'timeout', message: 'YouTube took too long to respond.' };
  return { code: 'extract_failed', message: msg.replace(/^ERROR:\s*/i, '').slice(0, 200) };
}

/* ----------------------------------------------------------------- formats */

const has = (c) => Boolean(c) && c !== 'none';
const family = (vcodec = '') =>
  vcodec.startsWith('avc') ? 'avc' : /^vp0?9/.test(vcodec) ? 'vp9' : vcodec.startsWith('av01') ? 'av1' : 'other';
const isHttp = (f) => f.url && /^https?$/.test(f.protocol ?? 'https');
const isHls = (f) => f.url && /^m3u8/.test(f.protocol ?? '');

function pickFormats(meta, { maxHeight, maxFps, codec }) {
  const formats = meta.formats ?? [];
  const fits = (f) => (f.height || 0) <= maxHeight;

  const progressive = formats
    .filter((f) => isHttp(f) && has(f.vcodec) && has(f.acodec))
    .sort((a, b) => (b.ext === 'mp4') - (a.ext === 'mp4') || (b.height || 0) - (a.height || 0))[0];

  const videoOnly = formats
    .filter((f) => isHttp(f) && has(f.vcodec) && !has(f.acodec) && fits(f) && family(f.vcodec) !== 'other')
    .sort(
      (a, b) =>
        (family(b.vcodec) === codec) - (family(a.vcodec) === codec) ||
        (family(b.vcodec) === 'avc') - (family(a.vcodec) === 'avc') ||
        (b.height || 0) - (a.height || 0) ||
        ((b.fps || 30) <= maxFps) - ((a.fps || 30) <= maxFps) ||
        (b.tbr || 0) - (a.tbr || 0),
    )[0];

  const wantsWebmAudio = videoOnly && family(videoOnly.vcodec) !== 'avc';
  const audioOnly = formats
    .filter((f) => isHttp(f) && has(f.acodec) && !has(f.vcodec))
    .sort(
      (a, b) =>
        (b.language_preference ?? -1) - (a.language_preference ?? -1) ||
        ((b.ext === 'webm') === wantsWebmAudio) - ((a.ext === 'webm') === wantsWebmAudio) ||
        // ~128 kbps is plenty in a car; avoid the 48 kbps "low" tracks.
        Math.abs((a.abr || 0) - 128) - Math.abs((b.abr || 0) - 128),
    )[0];

  const hls = formats
    .filter((f) => isHls(f) && has(f.vcodec) && fits(f))
    .sort(
      (a, b) =>
        has(b.acodec) - has(a.acodec) ||
        (family(b.vcodec) === 'avc') - (family(a.vcodec) === 'avc') ||
        (b.height || 0) - (a.height || 0) ||
        ((b.fps || 30) <= maxFps) - ((a.fps || 30) <= maxFps),
    )[0];

  return { progressive, videoOnly, audioOnly, hls };
}

/**
 * GET /api/youtube/resolve?url=<watch url or id>&h=<max height>&fps=<max fps>&codec=avc|vp9
 */
export async function handleResolve(req, res) {
  const videoId = videoIdFromInput(String(req.query.url ?? req.query.id ?? ''));
  if (!videoId) throw new HttpError(400, 'Invalid video id/url');

  const maxHeight = Math.min(Math.max(Number(req.query.h) || 720, 240), 1080);
  const maxFps = Math.min(Math.max(Number(req.query.fps) || 30, 24), 60);
  const codec = req.query.codec === 'vp9' ? 'vp9' : 'avc';

  let meta;
  try {
    meta = await extractMeta(videoId);
  } catch (e) {
    const failure = describeFailure(e);
    res.status(502).json({ error: failure.message, code: failure.code });
    return;
  }

  const base = baseUrlFromReq(req);
  const media = (u) => `${base}/api/youtube/proxy?url=${encodeURIComponent(u)}`;
  const playlist = (u) => `${base}/api/track/proxy?url=${encodeURIComponent(u)}`;

  const { progressive, videoOnly, audioOnly, hls } = pickFormats(meta, { maxHeight, maxFps, codec });
  const isLive = Boolean(meta.is_live);

  const out = {
    id: videoId,
    title: meta.title ?? 'Video',
    channel: meta.uploader ?? meta.channel ?? '',
    duration: meta.duration ?? null,
    thumbnail: `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`,
    isLive,
  };

  if (isLive) {
    if (!hls) throw new HttpError(502, 'This live stream has no playable HLS variant');
    Object.assign(out, { hlsUrl: playlist(hls.url), height: hls.height ?? null });
  } else {
    const adaptive = videoOnly && audioOnly && (videoOnly.height || 0) > (progressive?.height || 0);
    if (adaptive) {
      Object.assign(out, {
        videoUrl: media(videoOnly.url),
        audioUrl: media(audioOnly.url),
        height: videoOnly.height ?? null,
        fps: videoOnly.fps ?? null,
        vcodec: family(videoOnly.vcodec),
      });
    } else if (progressive) {
      Object.assign(out, {
        videoUrl: media(progressive.url),
        height: progressive.height ?? null,
        fps: progressive.fps ?? null,
        vcodec: family(progressive.vcodec),
      });
    } else if (hls) {
      Object.assign(out, { hlsUrl: playlist(hls.url), height: hls.height ?? null });
    } else {
      throw new HttpError(502, 'No playable YouTube formats found');
    }
    // Always offer the muxed stream too: it is what a plain <video> can play.
    if (progressive) out.progressiveUrl = media(progressive.url);
  }

  res.set('Cache-Control', 'no-store');
  res.json(out);
}

/* ------------------------------------------------------------------ search */

const thumb = (id) => `https://i.ytimg.com/vi/${id}/mqdefault.jpg`;

async function searchInnertube(q, limit) {
  const yt = await getYouTube();
  const search = await yt.search(q, { type: 'video' });
  return (search.results ?? [])
    .filter((n) => n.id && (n.type === 'Video' || n.type === 'ReelItem'))
    .slice(0, limit)
    .map((n) => ({
      videoId: n.id,
      title: n.title?.text ?? n.title?.toString?.() ?? 'Untitled',
      channel: n.author?.name ?? '',
      thumbnail: thumb(n.id),
      duration: n.duration?.text,
      views: n.short_view_count?.text ?? n.view_count?.text,
      isLive: Boolean(n.is_live),
    }));
}

async function searchYtdlp(q, limit) {
  const out = await ytdlp(['-J', '--flat-playlist', ...commonArgs(), `ytsearch${limit}:${q}`], 30_000);
  const data = JSON.parse(out);
  return (data.entries ?? []).filter((e) => e?.id).map((e) => ({
    videoId: e.id,
    title: e.title ?? 'Untitled',
    channel: e.channel ?? e.uploader ?? '',
    thumbnail: thumb(e.id),
    duration: e.duration_string,
    isLive: e.live_status === 'is_live',
  }));
}

const searchCache = new Map(); // key -> { at, results }

/** GET /api/youtube/search?q=...&limit=... */
export async function handleSearch(req, res) {
  const q = String(req.query.q ?? '').trim();
  const limit = Math.min(Number(req.query.limit) || 24, 50);
  if (!q) throw new HttpError(400, 'Missing q');

  const key = `${limit}:${q.toLowerCase()}`;
  const hit = searchCache.get(key);
  if (hit && Date.now() - hit.at < 10 * 60_000) {
    res.json({ results: hit.results });
    return;
  }

  let results;
  try {
    results = await searchInnertube(q, limit);
  } catch {
    results = await searchYtdlp(q, limit);
  }
  searchCache.set(key, { at: Date.now(), results });
  if (searchCache.size > 300) searchCache.delete(searchCache.keys().next().value);
  res.set('Cache-Control', 'public, max-age=300');
  res.json({ results });
}

/** GET /api/youtube/suggest?q=... → { suggestions: string[] } */
export async function handleSuggest(req, res) {
  const q = String(req.query.q ?? '').trim();
  if (!q) {
    res.json({ suggestions: [] });
    return;
  }
  const url = `https://suggestqueries.google.com/complete/search?client=firefox&ds=yt&q=${encodeURIComponent(q)}`;
  try {
    const upstream = await upstreamFetch(url, { signal: AbortSignal.timeout(4000) });
    const data = JSON.parse(Buffer.from(await upstream.arrayBuffer()).toString('utf8'));
    res.set('Cache-Control', 'public, max-age=600');
    res.json({ suggestions: Array.isArray(data?.[1]) ? data[1].slice(0, 8) : [] });
  } catch {
    res.json({ suggestions: [] });
  }
}

/* ------------------------------------------------------------- media proxy */

/** GET /api/youtube/proxy?url=<googlevideo url> — stream media with range support. */
export async function handleMediaProxy(req, res) {
  const target = await assertSafeUrl(String(req.query.url ?? ''));
  if (!/(\.googlevideo\.com|\.youtube\.com)$/i.test(target.hostname)) {
    throw new HttpError(403, 'Only googlevideo/youtube hosts allowed');
  }

  // googlevideo throttles long open-ended reads hard, but serves bounded ranges
  // at full speed. So whatever the player asks for, fetch upstream in bounded
  // chunks and stitch them into one continuous response.
  const m = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range ?? ''));
  const start = m ? Number(m[1]) : 0;
  const requestedEnd = m && m[2] !== '' ? Number(m[2]) : null;
  const signal = abortOnClose(res);

  res.set('Access-Control-Expose-Headers', EXPOSED);

  let pos = start;
  let end = requestedEnd;
  let headersSent = false;
  try {
    for (;;) {
      const chunkEnd = end === null ? pos + MEDIA_CHUNK - 1 : Math.min(pos + MEDIA_CHUNK - 1, end);
      const fetchChunk = () =>
        upstreamFetch(target.toString(), { headers: { Range: `bytes=${pos}-${chunkEnd}` }, signal });
      let upstream = await fetchChunk();
      while (upstream.status === 403 && !headersSent && Date.now() < settlingUntil && !signal.aborted) {
        upstream.body?.cancel().catch(() => {});
        await sleep(400);
        upstream = await fetchChunk();
      }
      if (upstream.status !== 206 && upstream.status !== 200) {
        upstream.body?.cancel().catch(() => {});
        if (!headersSent) res.status(upstream.status).json({ error: `Upstream responded ${upstream.status}` });
        else res.destroy();
        return;
      }

      const total = Number(/\/(\d+)\s*$/.exec(upstream.headers.get('content-range') ?? '')?.[1]);
      const ranged = upstream.status === 206 && Number.isFinite(total);
      if (!headersSent) {
        const type = upstream.headers.get('content-type');
        if (type) res.set('Content-Type', type);
        res.set('Accept-Ranges', 'bytes');
        res.set('Cache-Control', 'private, max-age=600');
        if (ranged) {
          if (end === null || end > total - 1) end = total - 1;
          if (m) {
            res.status(206);
            res.set('Content-Range', `bytes ${start}-${end}/${total}`);
          } else {
            res.status(200);
          }
          res.set('Content-Length', String(end - start + 1));
        } else {
          // Upstream ignored the range: pass its single response straight through.
          res.status(upstream.status);
          const len = upstream.headers.get('content-length');
          if (len) res.set('Content-Length', len);
        }
        headersSent = true;
      }

      const reader = upstream.body?.getReader();
      if (reader) {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          pos += value.byteLength;
          if (!res.write(value)) await once(res, 'drain');
        }
      }
      if (!ranged || pos > end) break;
    }
    res.end();
  } catch {
    if (!headersSent && !res.headersSent) res.status(502).json({ error: 'Upstream media fetch failed' });
    else res.destroy();
  }
}

const MEDIA_CHUNK = 2 * 1024 * 1024;
