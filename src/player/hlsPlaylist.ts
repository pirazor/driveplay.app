/**
 * HLS playlist helpers used by the in-car pipeline.
 *
 * Handing a master playlist to the demuxer makes it open every variant (one
 * playlist + one segment each) just to learn their resolutions, and a DVR-style
 * live playlist makes it fetch the oldest segment of the day. Both cost seconds
 * before the first frame, so we read playlists ourselves: pick one variant for
 * this display and network, and cut live playlists down to their newest
 * segments before the demuxer sees them.
 */

export interface Variant {
  url: string;
  height: number;
  bandwidth: number;
  fps: number;
  hevc: boolean;
}

export type Playlist =
  /** A master playlist whose variants carry their own audio. */
  | { kind: 'master'; variants: Variant[] }
  /** A media playlist (segments). */
  | { kind: 'media' }
  /** A master with separate audio renditions: the demuxer pairs those itself. */
  | { kind: 'complex' };

function attr(line: string, name: string): string | null {
  const m = new RegExp(`(?:^|[:,])${name}=("([^"]*)"|[^,]*)`).exec(line);
  return m ? (m[2] ?? m[1]) : null;
}

export async function readPlaylist(url: string, signal?: AbortSignal): Promise<Playlist> {
  const res = await fetch(url, { signal, cache: 'no-store' });
  if (!res.ok) throw new Error(`HTTP ${res.status} loading playlist`);
  const text = await res.text();
  if (!text.includes('#EXT-X-STREAM-INF')) return { kind: 'media' };
  if (/#EXT-X-MEDIA:[^\n]*TYPE=AUDIO[^\n]*URI=/.test(text)) return { kind: 'complex' };

  const lines = text.split(/\r?\n/).map((l) => l.trim());
  const variants: Variant[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith('#EXT-X-STREAM-INF')) continue;
    const uri = lines.slice(i + 1).find((l) => l && !l.startsWith('#'));
    if (!uri) continue;
    const codecs = attr(lines[i], 'CODECS') ?? '';
    const height = Number(attr(lines[i], 'RESOLUTION')?.split('x')[1]) || 0;
    // Audio-only variants list codecs but no video codec and no resolution.
    if (codecs && !/avc|hvc|hev|vp0?9|av01/i.test(codecs) && !height) continue;
    variants.push({
      url: new URL(uri, res.url || url).toString(),
      height,
      bandwidth: Number(attr(lines[i], 'BANDWIDTH')) || 0,
      fps: Number(attr(lines[i], 'FRAME-RATE')) || 0,
      hevc: /hvc1|hev1/i.test(codecs),
    });
  }
  return variants.length ? { kind: 'master', variants } : { kind: 'complex' };
}

/**
 * Best variant for a display and a network: the tallest one within the height
 * cap whose bitrate the connection can carry, H.264 before HEVC. `maxBitrate`
 * of 0 means "not measured yet".
 */
export function chooseVariant(variants: Variant[], maxHeight: number, maxBitrate = 0): Variant {
  const avc = variants.filter((v) => !v.hevc);
  const pool = avc.length ? avc : variants;
  const byRate = [...pool].sort((a, b) => a.bandwidth - b.bandwidth);
  const known = pool.filter((v) => v.height > 0);
  if (known.length === 0) {
    // No resolutions listed: the middle of the bitrate ladder, or what the network carries.
    const affordable = maxBitrate ? byRate.filter((v) => v.bandwidth <= maxBitrate) : [];
    return affordable.length ? affordable[affordable.length - 1] : byRate[Math.floor((byRate.length - 1) / 2)];
  }
  let fits = known.filter((v) => v.height <= maxHeight);
  if (fits.length === 0) fits = [known.reduce((a, b) => (b.height < a.height ? b : a))];
  if (maxBitrate) {
    const affordable = fits.filter((v) => v.bandwidth <= maxBitrate);
    fits = affordable.length ? affordable : [fits.reduce((a, b) => (b.bandwidth < a.bandwidth ? b : a))];
  }
  // Tallest; at the same height the lighter encode.
  return fits.sort((a, b) => b.height - a.height || a.bandwidth - b.bandwidth)[0];
}

export interface MediaSegment {
  url: string;
  seq: number;
  duration: number;
}

export interface MediaPlaylist {
  segments: MediaSegment[];
  targetDuration: number;
  live: boolean;
  /** Segments address byte ranges inside one file: whole-file caching must not be used. */
  byteRanges: boolean;
}

/** Parses a media playlist; null when the text is not one. */
export function parseMediaPlaylist(text: string, baseUrl: string): MediaPlaylist | null {
  if (!text.includes('#EXTINF')) return null;
  const segments: MediaSegment[] = [];
  let seq = 0;
  let targetDuration = 6;
  let pending: number | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) seq = Number(line.slice(22)) || 0;
    else if (line.startsWith('#EXT-X-TARGETDURATION:')) targetDuration = Number(line.slice(22)) || 6;
    else if (line.startsWith('#EXTINF:')) pending = parseFloat(line.slice(8)) || 0;
    else if (!line.startsWith('#') && pending !== null) {
      let url = line;
      try {
        url = new URL(line, baseUrl).href;
      } catch {
        /* keep as written */
      }
      segments.push({ url, seq: seq++, duration: pending });
      pending = null;
    }
  }
  return {
    segments,
    targetDuration,
    live: !text.includes('#EXT-X-ENDLIST'),
    byteRanges: text.includes('#EXT-X-BYTERANGE'),
  };
}

/**
 * Cuts a live media playlist down to its newest segments (at least
 * `minSegments`, covering at least `minSeconds`), keeping it a valid playlist:
 * the media/discontinuity sequence numbers advance by what was removed, and the
 * encryption key and init segment in force are carried over.
 *
 * The same function runs in the proxy (server/src/hlsProxy.js) to save the
 * download; this copy guarantees the result whichever proxy version answers.
 */
export function trimLivePlaylist(text: string, minSeconds = 12, minSegments = 3): string {
  if (!text.includes('#EXTINF') || text.includes('#EXT-X-ENDLIST')) return text;
  const lines = text.split(/\r?\n/);
  const scoped = /^#(EXTINF|EXT-X-(BYTERANGE|DISCONTINUITY$|KEY|MAP|PROGRAM-DATE-TIME|DATERANGE|GAP|BITRATE|CUE|PART))/;

  const headerEnd = lines.findIndex((l) => scoped.test(l.trim()) || (l.trim() !== '' && !l.trim().startsWith('#')));
  if (headerEnd < 0) return text;
  const segs: { from: number; to: number; duration: number }[] = [];
  let from = headerEnd;
  let duration = 0;
  for (let i = headerEnd; i < lines.length; i++) {
    const l = lines[i].trim();
    if (l.startsWith('#EXTINF:')) duration = parseFloat(l.slice(8)) || 0;
    else if (l && !l.startsWith('#')) {
      segs.push({ from, to: i, duration });
      from = i + 1;
      duration = 0;
    }
  }
  if (segs.length <= minSegments) return text;

  let first = segs.length;
  let total = 0;
  while (first > 0 && (segs.length - first < minSegments || total < minSeconds)) {
    first--;
    total += segs[first].duration;
  }
  if (first === 0) return text;

  let key: string | null = null;
  let map: string | null = null;
  let discontinuities = 0;
  for (let i = headerEnd; i < segs[first].from; i++) {
    const l = lines[i].trim();
    if (l.startsWith('#EXT-X-KEY:')) key = l;
    else if (l.startsWith('#EXT-X-MAP:')) map = l;
    else if (l === '#EXT-X-DISCONTINUITY') discontinuities++;
  }

  const header = lines.slice(0, headerEnd);
  const bump = (tag: string, by: number) => {
    const at = header.findIndex((l) => l.trim().startsWith(tag));
    if (at >= 0) header[at] = tag + ((Number(header[at].trim().slice(tag.length)) || 0) + by);
    else if (by > 0) header.splice(1, 0, tag + by);
  };
  bump('#EXT-X-MEDIA-SEQUENCE:', first);
  bump('#EXT-X-DISCONTINUITY-SEQUENCE:', discontinuities);

  return [...header, ...(key ? [key] : []), ...(map ? [map] : []), ...lines.slice(segs[first].from)].join('\n');
}
