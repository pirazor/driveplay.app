import { parseMediaPlaylist, trimLivePlaylist, type MediaPlaylist } from './hlsPlaylist';
import { retryFetch } from './retryFetch';

/**
 * HLS loader — the demuxer's `fetch`, with a read-ahead cache behind it.
 *
 * Left alone, the demuxer downloads each segment only when the decoder reaches
 * it, so every segment boundary is a race against the network — fine on Wi-Fi,
 * a stall every few seconds on a car's mobile link. This loader:
 *
 *  - downloads every segment exactly once, whole, and answers the demuxer's
 *    range requests from memory — as the bytes arrive, so the first frame does
 *    not wait for the end of the first segment;
 *  - reads the media playlist itself and keeps downloading the next segments
 *    (one at a time, up to ~20 s ahead) before the demuxer asks for them;
 *  - polls live playlists so a new segment is fetched the moment it is published;
 *  - trims live playlists to their newest segments (see trimLivePlaylist);
 *  - measures download speed, which the engine uses to pick a quality.
 */

const AHEAD_SECONDS = 20; // download this much beyond the segment being read
const AHEAD_SEGMENTS = 4;
const CACHE_BYTES = 56 * 1024 * 1024;
const MAX_SEGMENT_BYTES = 40 * 1024 * 1024; // larger than this is not a segment: don't cache it whole
const IDLE_MS = 30_000; // a playlist nobody reads for this long stops being polled

/** Download speed shared by every loader, so a channel change starts at the right quality. */
export const network = { bps: 0, samples: 0 };

function recordSpeed(bytes: number, ms: number): void {
  if (bytes < 96 * 1024 || ms < 30) return; // too small to say anything
  const bps = (bytes * 8) / (ms / 1000);
  network.bps = network.samples ? network.bps * 0.65 + bps * 0.35 : bps;
  network.samples++;
}

class HttpError extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${status}`);
  }
}

interface Entry {
  url: string;
  playlist: boolean;
  chunks: Uint8Array[];
  received: number;
  total: number | null;
  type: string;
  /** 0 until the response headers are in. */
  status: number;
  done: boolean;
  error: unknown;
  /** Too large to cache: requests go straight to the network. */
  bypass: boolean;
  evicted: boolean;
  wake: Array<() => void>;
  abort: AbortController;
  fetchedAt: number;
  lastUsed: number;
}

interface TrackedList extends MediaPlaylist {
  url: string;
  /** Sequence number of the segment the demuxer asked for last (-1: none yet). */
  cursor: number;
  lastRead: number;
  /** Size of the playlist as downloaded; a huge one is polled less often. */
  rawBytes: number;
}

const normalize = (url: string): string => {
  try {
    return new URL(url, window.location.href).href;
  } catch {
    return url;
  }
};

const looksLikePlaylist = (url: string): boolean => {
  let inner = url;
  try {
    inner = new URL(url).searchParams.get('url') ?? url;
  } catch {
    /* relative or odd URL: test it as written */
  }
  return /\.m3u8?(?:$|[?#&])/i.test(inner);
};

const abortError = (): Error => new DOMException('The operation was aborted.', 'AbortError');

export class HlsLoader {
  private entries = new Map<string, Entry>();
  private lists = new Map<string, TrackedList>();
  private segmentOwner = new Map<string, { listUrl: string; seq: number }>();
  private rootUrl: string | null = null;
  private passthrough = false;
  private pumping = false;
  private disposed = false;
  private poll = 0;

  /** @param trim cut live playlists to their newest segments before the demuxer reads them */
  constructor(private readonly trim: boolean) {
    this.poll = window.setInterval(() => this.refreshLive(), 1000);
  }

  /** Drop-in `fetch` for the demuxer. */
  readonly fetch: typeof fetch = async (input, init) => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = normalize(raw);
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    const range = headers.get('Range');
    const signal = init?.signal ?? undefined;
    if (signal?.aborted) throw abortError();
    this.rootUrl ??= url;

    const owner = this.segmentOwner.get(url);
    const read = this.lists.get(owner ? owner.listUrl : url);
    if (read) {
      read.lastRead = performance.now();
      if (owner) read.cursor = owner.seq;
    }

    if (this.passthrough && !looksLikePlaylist(url)) return this.direct(url, range, signal);
    const entry = this.open(url);
    const response = await this.respond(entry, range, signal);
    if (owner) {
      this.evict();
      void this.pump();
    }
    return response;
  };

  dispose(): void {
    this.disposed = true;
    window.clearInterval(this.poll);
    for (const e of this.entries.values()) {
      e.evicted = true;
      e.abort.abort();
      this.notify(e);
    }
    this.entries.clear();
    this.lists.clear();
    this.segmentOwner.clear();
  }

  /** Seconds of media downloaded beyond the segment being read (diagnostics). */
  stats() {
    let ahead = 0;
    let held = 0;
    for (const e of this.entries.values()) held += e.received;
    for (const list of this.lists.values()) {
      for (const s of list.segments) {
        if (s.seq > list.cursor && this.entries.get(s.url)?.done) ahead += s.duration;
      }
    }
    return { aheadSeconds: +ahead.toFixed(1), heldMB: +(held / 1048576).toFixed(1), mbps: +(network.bps / 1e6).toFixed(2) };
  }

  /* --------------------------------------------------------------- cache */

  private open(url: string): Entry {
    const now = performance.now();
    const existing = this.entries.get(url);
    if (existing && !existing.evicted) {
      const list = this.lists.get(url);
      // A live playlist is only good until the next segment may have been published.
      const stale = existing.playlist && existing.done && list?.live && now - existing.fetchedAt > this.maxAge(list);
      if (!stale) {
        existing.lastUsed = now;
        return existing;
      }
    }
    const entry: Entry = {
      url,
      playlist: looksLikePlaylist(url),
      chunks: [],
      received: 0,
      total: null,
      type: '',
      status: 0,
      done: false,
      error: null,
      bypass: false,
      evicted: false,
      wake: [],
      abort: new AbortController(),
      fetchedAt: now,
      lastUsed: now,
    };
    this.entries.set(url, entry);
    void this.download(entry);
    return entry;
  }

  private maxAge(list: TrackedList): number {
    // Normally twice per segment; an untrimmed DVR playlist (megabytes) only once.
    const perSegment = list.rawBytes > 64 * 1024 ? 1000 : 500;
    return Math.min(perSegment === 1000 ? 10_000 : 4000, Math.max(1000, list.targetDuration * perSegment));
  }

  private async download(entry: Entry): Promise<void> {
    let headersAt = 0;
    try {
      const res = await retryFetch(entry.url, { signal: entry.abort.signal, cache: 'no-store' });
      if (!res.ok || !res.body) throw new HttpError(res.status || 502);
      entry.type = res.headers.get('content-type') ?? '';
      entry.playlist ||= /mpegurl/i.test(entry.type);
      if (!entry.playlist) {
        const length = Number(res.headers.get('content-length'));
        if (length > MAX_SEGMENT_BYTES) {
          // One big file (not a segment): let the demuxer range-read it directly.
          entry.bypass = true;
          this.passthrough = true;
          entry.status = res.status;
          entry.abort.abort();
          this.entries.delete(entry.url);
          return;
        }
        if (length > 0) entry.total = length;
      }
      entry.status = res.status;
      headersAt = performance.now();
      this.notify(entry);

      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        entry.chunks.push(value);
        entry.received += value.byteLength;
        if (!entry.playlist) this.notify(entry);
      }
      if (entry.playlist) this.acceptPlaylist(entry);
      else recordSpeed(entry.received, performance.now() - headersAt);
      entry.total = entry.received;
      entry.done = true;
    } catch (err) {
      entry.error = err;
      // A failed download is not cached: the demuxer's retry gets a fresh attempt.
      if (this.entries.get(entry.url) === entry) this.entries.delete(entry.url);
    } finally {
      this.notify(entry);
    }
  }

  private acceptPlaylist(entry: Entry): void {
    const whole = new Uint8Array(entry.received);
    let at = 0;
    for (const c of entry.chunks) {
      whole.set(c, at);
      at += c.byteLength;
    }
    const rawBytes = whole.byteLength;
    let text = new TextDecoder().decode(whole);
    let media = parseMediaPlaylist(text, entry.url);
    if (media?.live && this.trim) {
      text = trimLivePlaylist(text);
      media = parseMediaPlaylist(text, entry.url);
    }
    if (media) {
      if (media.byteRanges) this.passthrough = true;
      const previous = this.lists.get(entry.url);
      const list: TrackedList = {
        ...media,
        url: entry.url,
        cursor: previous?.cursor ?? -1,
        lastRead: previous?.lastRead ?? performance.now(),
        rawBytes,
      };
      this.lists.set(entry.url, list);
      for (const s of media.segments) this.segmentOwner.set(s.url, { listUrl: entry.url, seq: s.seq });
      const bytes = new TextEncoder().encode(text);
      entry.chunks = [bytes];
      entry.received = bytes.byteLength;
      queueMicrotask(() => void this.pump());
    }
  }

  /** Answers one request from the cache, streaming bytes as they arrive. */
  private async respond(entry: Entry, range: string | null, signal?: AbortSignal): Promise<Response> {
    while (entry.status === 0 && !entry.error && !entry.bypass) await this.wait(entry, signal);
    if (entry.bypass) return this.direct(entry.url, range, signal);
    // Playlists (rewritten once complete) and bodies of unknown length are served whole.
    if (entry.playlist || entry.total === null) {
      while (!entry.done && !entry.error) await this.wait(entry, signal);
    }
    if (entry.error && !entry.done) {
      if (entry.error instanceof HttpError) return new Response(null, { status: entry.error.status });
      throw entry.error;
    }

    const total = entry.total ?? entry.received;
    const type = entry.playlist ? 'application/vnd.apple.mpegurl' : entry.type || 'application/octet-stream';
    const m = range ? /^bytes=(\d+)-(\d*)$/.exec(range.trim()) : null;
    if (!m) {
      return new Response(this.stream(entry, 0, total - 1, signal), {
        status: 200,
        headers: { 'Content-Type': type, 'Content-Length': String(total), 'Accept-Ranges': 'bytes' },
      });
    }
    const start = Number(m[1]);
    if (start >= total) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${total}` } });
    const end = m[2] === '' ? total - 1 : Math.min(Number(m[2]), total - 1);
    return new Response(this.stream(entry, start, end, signal), {
      status: 206,
      headers: {
        'Content-Type': type,
        'Content-Range': `bytes ${start}-${end}/${total}`,
        'Content-Length': String(end - start + 1),
        'Accept-Ranges': 'bytes',
      },
    });
  }

  private stream(entry: Entry, start: number, end: number, signal?: AbortSignal): ReadableStream<Uint8Array> {
    let pos = start;
    let index = 0; // chunk holding `pos`
    let offset = 0; // byte offset of that chunk
    return new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        for (;;) {
          if (signal?.aborted) return controller.error(abortError());
          if (pos > end) return controller.close();
          if (entry.evicted) return controller.error(new Error('Segment left the cache.'));
          if (pos < entry.received) {
            while (offset + entry.chunks[index].byteLength <= pos) offset += entry.chunks[index++].byteLength;
            const chunk = entry.chunks[index];
            const to = Math.min(chunk.byteLength, end + 1 - offset);
            controller.enqueue(chunk.slice(pos - offset, to));
            pos = offset + to;
            entry.lastUsed = performance.now();
            return;
          }
          if (entry.error) return controller.error(entry.error);
          if (entry.done) return controller.close();
          try {
            await this.wait(entry, signal);
          } catch (err) {
            return controller.error(err);
          }
        }
      },
    });
  }

  private direct(url: string, range: string | null, signal?: AbortSignal): Promise<Response> {
    return retryFetch(url, { headers: range ? { Range: range } : undefined, signal, cache: 'no-store' });
  }

  private wait(entry: Entry, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(abortError());
      entry.wake.push(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      });
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  private notify(entry: Entry): void {
    if (entry.wake.length === 0) return;
    const wake = entry.wake;
    entry.wake = [];
    for (const w of wake) w();
  }

  /* ---------------------------------------------------------- read-ahead */

  private active(list: TrackedList): boolean {
    return performance.now() - list.lastRead < IDLE_MS;
  }

  /** The next segment worth downloading before the demuxer asks for it. */
  private nextWanted(): string | null {
    for (const list of this.lists.values()) {
      if (!this.active(list)) continue;
      // Before the first read, only the playlist the engine opened gets a head start.
      if (list.cursor < 0 && list.url !== this.rootUrl) continue;
      let seconds = 0;
      let count = 0;
      for (const s of list.segments) {
        if (s.seq <= list.cursor) continue;
        if (count >= AHEAD_SEGMENTS || seconds >= AHEAD_SECONDS) break;
        if (list.cursor < 0 && count >= 1) break;
        const entry = this.entries.get(s.url);
        if (!entry || entry.evicted) return s.url;
        seconds += s.duration;
        count++;
      }
    }
    return null;
  }

  /** Downloads upcoming segments one after another (parallel downloads would share the link). */
  private async pump(): Promise<void> {
    if (this.pumping || this.disposed || this.passthrough) return;
    this.pumping = true;
    try {
      for (;;) {
        const url = this.nextWanted();
        if (!url || this.disposed) break;
        const entry = this.open(url);
        while (!entry.done && !entry.error && !entry.evicted && !entry.bypass) await this.wait(entry);
        if (!entry.done) break; // failed: the demuxer's own request will retry it
      }
    } finally {
      this.pumping = false;
    }
  }

  /** Re-reads live playlists so new segments are found (and fetched) as they are published. */
  private refreshLive(): void {
    if (this.disposed) return;
    const now = performance.now();
    for (const list of this.lists.values()) {
      if (!list.live || !this.active(list)) continue;
      const entry = this.entries.get(list.url);
      if (entry && (!entry.done || now - entry.fetchedAt < this.maxAge(list))) continue;
      this.open(list.url);
    }
  }

  private evict(): void {
    const now = performance.now();
    let held = 0;
    for (const [url, entry] of this.entries) {
      if (entry.playlist) continue;
      const owner = this.segmentOwner.get(url);
      const current = owner ? this.lists.get(owner.listUrl) : undefined;
      const behind = owner && current ? owner.seq < current.cursor - 1 : now - entry.lastUsed > 120_000;
      if (behind && now - entry.lastUsed > 4000) this.drop(url, entry);
      else held += entry.received;
    }
    if (held > CACHE_BYTES) {
      const oldest = [...this.entries].filter(([, e]) => !e.playlist).sort((a, b) => a[1].lastUsed - b[1].lastUsed);
      for (const [url, entry] of oldest) {
        if (held <= CACHE_BYTES || now - entry.lastUsed < 4000) break;
        held -= entry.received;
        this.drop(url, entry);
      }
    }
    // Forget segments that have left their playlist.
    if (this.segmentOwner.size > 400) {
      for (const [url, owner] of this.segmentOwner) {
        const current = this.lists.get(owner.listUrl);
        if (!current || owner.seq < current.cursor - 2) this.segmentOwner.delete(url);
      }
    }
  }

  private drop(url: string, entry: Entry): void {
    entry.evicted = true;
    entry.abort.abort();
    entry.chunks = [];
    this.entries.delete(url);
    this.notify(entry);
  }
}
