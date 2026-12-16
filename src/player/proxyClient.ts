import type { Channel, StreamSpec, YouTubeVideo } from '../data/types';

/**
 * Client for the media backend (`server/`): HLS proxy, channel catalog with
 * health, and YouTube search / suggest / resolve.
 *
 * Base URL precedence: `localStorage.mediaApiBase` (runtime override, no
 * rebuild) → `VITE_MEDIA_API_BASE` (build time) → the production backend.
 */
const DEFAULT_API_BASE = 'https://media.srv1473374.hstgr.cloud';

function resolveApiBase(): string {
  let runtime = '';
  try {
    runtime = localStorage.getItem('mediaApiBase') ?? '';
  } catch {
    /* localStorage unavailable */
  }
  return (runtime || import.meta.env.VITE_MEDIA_API_BASE || DEFAULT_API_BASE).replace(/\/$/, '');
}

export const API_BASE = resolveApiBase();

/** A backend failure with a message that is safe to show a passenger. */
export class BackendError extends Error {
  constructor(
    message: string,
    readonly code: string = 'backend',
  ) {
    super(message);
  }
}

async function getJson<T>(path: string, timeoutMs: number): Promise<T> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}`, { signal: ctrl.signal });
  } catch {
    throw new BackendError(
      ctrl.signal.aborted ? 'The media server took too long to respond.' : 'Cannot reach the media server.',
      ctrl.signal.aborted ? 'timeout' : 'network',
    );
  } finally {
    clearTimeout(timer);
  }
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    throw new BackendError(body?.error ?? `Media server error (${res.status}).`, body?.code ?? `http_${res.status}`);
  }
  return body as T;
}

/** Route an HLS playlist (and, via rewriting, all its segments) through the proxy. */
export function proxyHls(url: string): string {
  return `${API_BASE}/api/track/proxy?url=${encodeURIComponent(url)}`;
}

export function channelStream(channel: Channel): StreamSpec {
  return { url: proxyHls(channel.url), hls: true, live: true };
}

/** Catalog + health from the backend. */
export async function fetchChannels(): Promise<Channel[]> {
  const data = await getJson<{ channels: Channel[] }>('/api/channels', 8000);
  return data.channels;
}

export async function checkHealth(): Promise<{ ok: boolean; youtube: boolean }> {
  return getJson('/health', 6000);
}

interface ResolveResponse {
  title: string;
  channel: string;
  duration: number | null;
  isLive: boolean;
  height?: number | null;
  videoUrl?: string;
  audioUrl?: string;
  progressiveUrl?: string;
  hlsUrl?: string;
}

export interface ResolvedYouTube {
  stream: StreamSpec;
  title: string;
  channel: string;
  height: number | null;
}

type StreamLimits = { maxHeight: number; maxFps: number | null };
/** `fresh`: the last stream URLs stopped working; have the server extract new ones. */
type ResolveOptions = StreamLimits & { fresh?: boolean };
const limitsQuery = (opts: ResolveOptions) =>
  `h=${opts.maxHeight}&fps=${opts.maxFps ?? 60}${opts.fresh ? '&fresh=1' : ''}`;

/** Server-side extraction → stream URLs shaped for the canvas player. */
export async function resolveYouTube(videoId: string, opts: ResolveOptions): Promise<ResolvedYouTube> {
  const q = `url=${encodeURIComponent(videoId)}&${limitsQuery(opts)}`;
  return toResolved(await getJson<ResolveResponse>(`/api/youtube/resolve?${q}`, 70_000));
}

/**
 * A YouTube channel played as a TV channel: what it is broadcasting right now,
 * or its latest finished broadcast when it is off air.
 */
export async function resolveYouTubeChannel(handle: string, opts: ResolveOptions): Promise<ResolvedYouTube> {
  const q = `channel=${encodeURIComponent(handle)}&${limitsQuery(opts)}`;
  return toResolved(await getJson<ResolveResponse>(`/api/youtube/live?${q}`, 70_000));
}

function toResolved(r: ResolveResponse): ResolvedYouTube {
  const url = r.hlsUrl ?? r.videoUrl;
  if (!url) throw new BackendError('No playable stream was found for this video.', 'no_stream');
  return {
    title: r.title,
    channel: r.channel,
    height: r.height ?? null,
    stream: {
      url,
      audioUrl: r.hlsUrl ? undefined : r.audioUrl,
      progressiveUrl: r.progressiveUrl,
      hls: Boolean(r.hlsUrl),
      live: r.isLive,
      duration: !r.isLive && r.duration ? r.duration : undefined,
    },
  };
}

/**
 * Ask the server to extract a video ahead of time. Extraction is the slow part
 * of starting a YouTube video (~4 s) and the server keeps the result, so the
 * next tap on this video starts without it.
 */
export function prefetchYouTube(videoId: string): void {
  void fetch(`${API_BASE}/api/youtube/resolve?url=${encodeURIComponent(videoId)}&h=720`).catch(() => {});
}

export async function searchYouTube(query: string, limit = 24): Promise<YouTubeVideo[]> {
  const data = await getJson<{ results: YouTubeVideo[] }>(
    `/api/youtube/search?q=${encodeURIComponent(query)}&limit=${limit}`,
    25_000,
  );
  return data.results ?? [];
}

/** `@handle` typed (or tapped) instead of search words: show that channel. */
export const isChannelHandle = (query: string): boolean => /^@[\w.-]{3,30}$/.test(query);

/** A channel's live broadcasts first, then its latest uploads and past broadcasts. */
export async function channelVideos(handle: string): Promise<YouTubeVideo[]> {
  const data = await getJson<{ results: YouTubeVideo[] }>(
    `/api/youtube/channel?id=${encodeURIComponent(handle)}`,
    40_000,
  );
  return data.results ?? [];
}

export async function suggestYouTube(query: string): Promise<string[]> {
  try {
    const data = await getJson<{ suggestions: string[] }>(
      `/api/youtube/suggest?q=${encodeURIComponent(query)}`,
      5000,
    );
    return data.suggestions ?? [];
  } catch {
    return [];
  }
}
