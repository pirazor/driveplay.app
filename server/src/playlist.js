/**
 * Cuts a live media playlist down to its newest segments (at least
 * `minSegments`, covering at least `minSeconds`), keeping it a valid playlist:
 * the media / discontinuity sequence numbers advance by what was removed, and
 * the encryption key and init segment in force are carried over.
 *
 * Why: broadcasters with catch-up TV publish a whole day in the live playlist
 * (TRT: ~14,000 segments, over a megabyte) and players re-download it every few
 * seconds. The in-car player only ever needs the newest few segments, so asking
 * for `&tail=<seconds>` turns each refresh into a few hundred bytes.
 *
 * Mirrors trimLivePlaylist in src/player/hlsPlaylist.ts — keep them in step.
 */
export function trimLivePlaylist(text, minSeconds = 12, minSegments = 3) {
  if (!text.includes('#EXTINF') || text.includes('#EXT-X-ENDLIST')) return text;
  const lines = text.split(/\r?\n/);
  const scoped = /^#(EXTINF|EXT-X-(BYTERANGE|DISCONTINUITY$|KEY|MAP|PROGRAM-DATE-TIME|DATERANGE|GAP|BITRATE|CUE|PART))/;

  const headerEnd = lines.findIndex((l) => scoped.test(l.trim()) || (l.trim() !== '' && !l.trim().startsWith('#')));
  if (headerEnd < 0) return text;
  const segs = [];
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

  let key = null;
  let map = null;
  let discontinuities = 0;
  for (let i = headerEnd; i < segs[first].from; i++) {
    const l = lines[i].trim();
    if (l.startsWith('#EXT-X-KEY:')) key = l;
    else if (l.startsWith('#EXT-X-MAP:')) map = l;
    else if (l === '#EXT-X-DISCONTINUITY') discontinuities++;
  }

  const header = lines.slice(0, headerEnd);
  const bump = (tag, by) => {
    const at = header.findIndex((l) => l.trim().startsWith(tag));
    if (at >= 0) header[at] = tag + ((Number(header[at].trim().slice(tag.length)) || 0) + by);
    else if (by > 0) header.splice(1, 0, tag + by);
  };
  bump('#EXT-X-MEDIA-SEQUENCE:', first);
  bump('#EXT-X-DISCONTINUITY-SEQUENCE:', discontinuities);

  return [...header, ...(key ? [key] : []), ...(map ? [map] : []), ...lines.slice(segs[first].from)].join('\n');
}
