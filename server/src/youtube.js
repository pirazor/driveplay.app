import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { config } from './config.js';
import { assertSafeUrl, HttpError } from './security.js';
import { upstreamFetch, abortOnClose, youtubeProxyFor, youtubeRegions, rememberYouTubeExit } from './http.js';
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
 *  - CHANNEL / LIVE: a YouTube channel as a TV channel — its broadcasts and
 *    uploads (yt-dlp tab listing), and "whatever it is showing right now".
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

function commonArgs(region = '') {
  const args = ['--no-warnings', '--no-playlist', '--socket-timeout', '15'];
  if (config.ytJsRuntime) args.push('--js-runtimes', config.ytJsRuntime);
  if (config.potBaseUrl) {
    args.push('--extractor-args', `youtubepot-bgutilhttp:base_url=${config.potBaseUrl}`);
  }
  if (existsSync(config.cookiesFile)) args.push('--cookies', config.cookiesFile);
  const proxy = youtubeProxyFor(region);
  if (proxy) args.push('--proxy', proxy);
  return args;
}

/* ------------------------------------------------------------------ extract */

const META_TTL = 25 * 60_000;
const LIVE_TTL = 3 * 60_000;
const metaCache = new Map(); // videoId -> { at, meta }
const inflight = new Map(); // videoId -> Promise<meta>
const FAIL_TTL = 60_000;
const FRESH_REUSE = 15_000; // a fresh extraction this recent is fresh enough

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
/** The video is kept to certain countries and this exit is not in one of them. */
const isGeoBlock = (err) => /in your (country|region|location)|geo.?(restrict|block)/i.test(err?.message ?? '');

/**
 * Videos listed through a country exit (a channel marked `region`) are
 * extracted through the same one: videoId -> region.
 */
const videoRegion = new Map();

/**
 * Client sets to try in order. The first is yt-dlp's default (or YTDLP_CLIENTS);
 * the second sticks to clients that don't need a PO token, which sometimes get
 * through when the default set is bot-walled.
 */
function clientAttempts() {
  const first = config.ytClients;
  return [first, 'android_vr,web_embedded,tv'].filter((c, i, a) => a.indexOf(c) === i);
}

/** One extraction through one exit, trying each client set. */
async function extractVia(videoId, region, retried = false) {
  const watch = `https://www.youtube.com/watch?v=${videoId}`;
  let lastError;
  for (const clients of clientAttempts()) {
    const args = ['-J', ...commonArgs(region)];
    if (clients) args.push('--extractor-args', `youtube:player_client=${clients}`);
    args.push(watch);
    try {
      const meta = JSON.parse(await ytdlp(args));
      if (Array.isArray(meta.formats) && meta.formats.some((f) => f.url)) return meta;
      lastError = new Error('No playable formats returned');
    } catch (e) {
      lastError = e;
      if (isBotWall(e) || isGeoBlock(e)) break;
    }
  }
  // A dropped connection on the way out (the egress proxy hiccuped) says
  // nothing about the video: give it one more go before reporting a failure.
  if (isTransient(lastError) && !retried) {
    await sleep(1500);
    return extractVia(videoId, region, true);
  }
  throw lastError;
}

/** YouTube's answer about the video itself: asking again changes nothing. */
const isFinal = (err) =>
  /private video|members-only|age-restricted|confirm your age|not available|unavailable|removed|terminated/i.test(
    err?.message ?? '',
  );
/** The request failed on the way (proxy, connection, YouTube's 5xx), not on its merits. */
const isTransient = (err) =>
  !isFinal(err) &&
  !isBotWall(err) &&
  !isGeoBlock(err) &&
  /proxy|connect|reset|refused|network|temporar|timed? ?out|EOF|HTTP Error 5\d\d|Unable to download|No playable formats/i.test(
    err?.message ?? '',
  ) &&
  !/yt-dlp timed out/.test(err?.message ?? '');

/**
 * `fresh`: the player is recovering from URLs that stopped working (or from a
 * failed extraction), so the remembered result is not good enough: extract
 * again, unless that was done moments ago.
 */
async function extractMeta(videoId, { fresh = false } = {}) {
  const cached = metaCache.get(videoId);
  const maxAge = fresh ? FRESH_REUSE : cached?.meta.is_live ? LIVE_TTL : META_TTL;
  if (cached && Date.now() - cached.at < maxAge) return cached.meta;
  const failed = failCache.get(videoId);
  if (!fresh && failed && Date.now() - failed.at < FAIL_TTL) throw failed.error;
  if (inflight.has(videoId)) return inflight.get(videoId);

  const run = (async () => {
    const began = Date.now();
    // The exit this video was listed through first; the other countries' exits
    // only when YouTube says the video is not shown where we asked from.
    const known = videoRegion.get(videoId) ?? '';
    const exits = [known, '', ...youtubeRegions].filter((r, i, a) => a.indexOf(r) === i);
    let lastError;
    for (const [i, region] of exits.entries()) {
      if (i > 0 && !isGeoBlock(lastError)) break;
      try {
        const meta = await extractVia(videoId, region);
        if (region) {
          videoRegion.set(videoId, region);
          for (const f of meta.formats) if (f.url) rememberYouTubeExit(f.url, region);
        }
        metaCache.set(videoId, { at: Date.now(), meta });
        settlingUntil = Date.now() + SETTLE_MS;
        const took = Date.now() - began;
        if (took > 8000) console.warn(`youtube: slow extraction of ${videoId} (${took} ms)`);
        if (metaCache.size > 200) metaCache.delete(metaCache.keys().next().value);
        return meta;
      } catch (e) {
        lastError = e;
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
  if (isGeoBlock(err)) {
    return { code: 'geo_blocked', message: 'YouTube only shows this video in its home country.' };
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

/** A failure the player can show: `{ error, code }` with the given status. */
class ResolveError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function sendResolveError(res, e) {
  if (!(e instanceof ResolveError)) throw e;
  res.status(e.status).json({ error: e.message, code: e.code });
}

/** Stream URLs for one video, shaped by the request's `h`, `fps` and `codec`. */
async function resolveStreams(req, videoId) {
  const maxHeight = Math.min(Math.max(Number(req.query.h) || 720, 240), 1080);
  const maxFps = Math.min(Math.max(Number(req.query.fps) || 30, 24), 60);
  const codec = req.query.codec === 'vp9' ? 'vp9' : 'avc';

  let meta;
  try {
    meta = await extractMeta(videoId, { fresh: req.query.fresh === '1' });
  } catch (e) {
    const failure = describeFailure(e);
    throw new ResolveError(502, failure.message, failure.code);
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
    if (!hls) throw new ResolveError(502, 'This live stream has no playable HLS variant', 'extract_failed');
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
      throw new ResolveError(502, 'No playable YouTube formats found', 'extract_failed');
    }
    // Always offer the muxed stream too: it is what a plain <video> can play.
    if (progressive) out.progressiveUrl = media(progressive.url);
  }
  return out;
}

/**
 * GET /api/youtube/resolve?url=<watch url or id>&h=<max height>&fps=<max fps>&codec=avc|vp9[&fresh=1]
 *
 * `fresh=1` (the player recovering from a stream that stopped working):
 * extract again instead of answering from memory.
 */
export async function handleResolve(req, res) {
  const videoId = videoIdFromInput(String(req.query.url ?? req.query.id ?? ''));
  if (!videoId) throw new HttpError(400, 'Invalid video id/url');
  res.set('Cache-Control', 'no-store');
  try {
    res.json(await resolveStreams(req, videoId));
  } catch (e) {
    sendResolveError(res, e);
  }
}

/* ---------------------------------------------------------------- channels */

const CHANNEL_REF = /^(@[\w.-]{3,30}|UC[\w-]{22})$/;
const FEED_FRESH = 2 * 60_000;
const FEED_STALE = 20 * 60_000;
const feedCache = new Map(); // channel -> { at, feed }
const feedInflight = new Map(); // channel -> Promise<feed>
const channelRegion = new Map(); // channel (lower case) -> region

/** Catalog channels declare the country their YouTube broadcasts are shown in. */
export function setChannelRegion(channel, region) {
  if (region) channelRegion.set(channel.toLowerCase(), region.toLowerCase());
}

const HIDDEN = new Set(['private', 'premium_only', 'subscriber_only', 'needs_auth']);

function clock(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return undefined;
  const s = Math.floor(seconds);
  const m = String(Math.floor((s % 3600) / 60));
  const sec = String(s % 60).padStart(2, '0');
  return s >= 3600 ? `${Math.floor(s / 3600)}:${m.padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

function compact(n) {
  if (!Number.isFinite(n) || n <= 0) return undefined;
  if (n < 1000) return String(n);
  const [value, unit] = n < 1e6 ? [n / 1e3, 'K'] : n < 1e9 ? [n / 1e6, 'M'] : [n / 1e9, 'B'];
  return `${value < 10 ? Math.round(value * 10) / 10 : Math.round(value)}${unit}`;
}

/** One tab of a channel (`streams` = broadcasts, `videos` = uploads), newest first. */
async function listTab(channel, tab, limit, region) {
  const page = `https://www.youtube.com/${channel.startsWith('@') ? channel : `channel/${channel}`}/${tab}`;
  const args = ['-J', '--flat-playlist', '--playlist-end', String(limit), ...commonArgs(region), page];
  const data = JSON.parse(await ytdlp(args, 30_000));
  return {
    name: data.channel ?? data.uploader ?? '',
    entries: (data.entries ?? []).filter(
      (e) => e?.id && e.live_status !== 'is_upcoming' && !HIDDEN.has(e.availability),
    ),
  };
}

async function loadFeed(channel) {
  const region = channelRegion.get(channel.toLowerCase()) ?? '';
  const [streams, uploads] = await Promise.allSettled([
    listTab(channel, 'streams', 16, region),
    listTab(channel, 'videos', 18, region),
  ]);
  // A channel may lack either tab; it is only a failure when neither answers.
  if (streams.status === 'rejected' && uploads.status === 'rejected') throw streams.reason;
  const tabs = [streams, uploads].map((t) => (t.status === 'fulfilled' ? t.value : { name: '', entries: [] }));
  const name = tabs[0].name || tabs[1].name || channel;

  const toVideo = (e) => {
    if (region) {
      videoRegion.set(e.id, region);
      if (videoRegion.size > 2000) videoRegion.delete(videoRegion.keys().next().value);
    }
    const isLive = e.live_status === 'is_live';
    const viewers = compact(isLive ? e.concurrent_view_count : e.view_count);
    return {
      videoId: e.id,
      title: e.title ?? 'Untitled',
      channel: name,
      thumbnail: thumb(e.id),
      duration: isLive ? undefined : clock(e.duration),
      views: viewers && (isLive ? `${viewers} watching` : viewers),
      isLive,
    };
  };
  const onAir = (e) => e.live_status === 'is_live';
  return {
    channel: name,
    // The most-watched broadcast first when YouTube tells us; its own order otherwise.
    live: tabs[0].entries
      .filter(onAir)
      .sort((a, b) => (b.concurrent_view_count || 0) - (a.concurrent_view_count || 0))
      .map(toVideo),
    replays: tabs[0].entries.filter((e) => !onAir(e)).map(toVideo),
    videos: tabs[1].entries.filter((e) => !onAir(e)).map(toVideo),
  };
}

/**
 * A channel's broadcasts and uploads. Answers from memory while the listing is
 * recent, and refreshes in the background when it is getting old, so a tap on
 * the channel never waits for YouTube twice.
 */
export async function channelFeed(channel) {
  if (!CHANNEL_REF.test(channel)) throw new HttpError(400, 'Invalid channel');
  const key = channel.toLowerCase();
  const refresh = () => {
    if (!feedInflight.has(key)) {
      const run = loadFeed(channel)
        .then((feed) => {
          feedCache.set(key, { at: Date.now(), feed });
          if (feedCache.size > 100) feedCache.delete(feedCache.keys().next().value);
          return feed;
        })
        .finally(() => feedInflight.delete(key));
      feedInflight.set(key, run);
    }
    return feedInflight.get(key);
  };
  const cached = feedCache.get(key);
  const age = cached ? Date.now() - cached.at : Infinity;
  if (age < FEED_FRESH) return cached.feed;
  if (age < FEED_STALE) {
    refresh().catch(() => {});
    return cached.feed;
  }
  return refresh();
}

const feedFailure = (e) => {
  if (e instanceof HttpError) return e;
  const failure = describeFailure(e);
  return new ResolveError(502, failure.code === 'extract_failed' ? 'Could not read this YouTube channel.' : failure.message, failure.code);
};

/** GET /api/youtube/channel?id=@handle → { channel, live, results } (live first) */
export async function handleChannel(req, res) {
  let feed;
  try {
    feed = await channelFeed(String(req.query.id ?? '').trim());
  } catch (e) {
    return sendResolveError(res, feedFailure(e));
  }
  const seen = new Set();
  const results = [...feed.live, ...feed.videos, ...feed.replays].filter(
    (v) => !seen.has(v.videoId) && seen.add(v.videoId),
  );
  res.set('Cache-Control', 'public, max-age=60');
  res.json({ channel: feed.channel, live: feed.live.length, results });
}

/**
 * GET /api/youtube/live?channel=@handle&h=…&fps=… — the channel as a TV
 * channel: stream URLs (same shape as /resolve) for what it is broadcasting
 * now, or for its latest finished broadcast when it is off air.
 */
export async function handleLive(req, res) {
  res.set('Cache-Control', 'no-store');
  try {
    let feed;
    try {
      feed = await channelFeed(String(req.query.channel ?? '').trim());
    } catch (e) {
      throw feedFailure(e);
    }
    const candidates = [...feed.live, ...feed.replays].slice(0, 3);
    if (candidates.length === 0) {
      throw new ResolveError(404, `${feed.channel} has no broadcasts to show right now.`, 'off_air');
    }
    let lastError;
    for (const video of candidates) {
      try {
        res.json(await resolveStreams(req, video.videoId));
        return;
      } catch (e) {
        lastError = e;
        // The server's own trouble will not be different for the next video.
        if (e.code === 'bot_check' || e.code === 'timeout') break;
      }
    }
    throw lastError;
  } catch (e) {
    sendResolveError(res, e);
  }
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
  // Failures in a row. Anything between here and googlevideo (the egress
  // proxy, a reset connection, a 403/5xx flap) is retried and the response
  // resumes at the byte it broke off at, so the player never sees it.
  let failures = 0;
  const retry = async () => {
    if (signal.aborted || ++failures > MEDIA_RETRIES) return false;
    await sleep(400 * failures);
    return !signal.aborted;
  };
  const giveUp = (status) => {
    if (!headersSent) res.status(status).json({ error: `Upstream responded ${status}` });
    else res.destroy();
  };
  try {
    for (;;) {
      const chunkEnd = end === null ? pos + MEDIA_CHUNK - 1 : Math.min(pos + MEDIA_CHUNK - 1, end);
      const fetchChunk = () =>
        upstreamFetch(target.toString(), { headers: { Range: `bytes=${pos}-${chunkEnd}` }, signal });
      let upstream;
      try {
        upstream = await fetchChunk();
        while (upstream.status === 403 && !headersSent && Date.now() < settlingUntil && !signal.aborted) {
          upstream.body?.cancel().catch(() => {});
          await sleep(400);
          upstream = await fetchChunk();
        }
      } catch (e) {
        if (await retry()) continue;
        throw e;
      }
      if (upstream.status !== 206 && upstream.status !== 200) {
        upstream.body?.cancel().catch(() => {});
        // 416 and the like are answers; 403 / 429 / 5xx are often a passing state.
        const passing = upstream.status === 403 || upstream.status === 429 || upstream.status >= 500;
        if (passing && (await retry())) continue;
        if (passing) console.warn(`youtube: media ${upstream.status} after ${MEDIA_RETRIES} retries`);
        return giveUp(upstream.status);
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
      } else if (!ranged) {
        // Mid-response, only a ranged answer can be stitched on.
        upstream.body?.cancel().catch(() => {});
        if (await retry()) continue;
        return giveUp(502);
      }

      const reader = upstream.body?.getReader();
      if (reader) {
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            pos += value.byteLength;
            failures = 0; // bytes are flowing: the next hiccup starts a new count
            if (!res.write(value)) await once(res, 'drain');
          }
        } catch (e) {
          // The connection broke mid-chunk: pick up from the byte we got to.
          if (ranged && (await retry())) continue;
          throw e;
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
const MEDIA_RETRIES = 4;
