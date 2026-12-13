import { useEffect, useRef, useState } from 'react';
import { Search, X } from 'lucide-react';
import type { MediaItem, YouTubeVideo } from '../data/types';
import { channelVideos, isChannelHandle, searchYouTube, suggestYouTube } from '../player/proxyClient';
import { usePlayer } from '../state/PlayerContext';
import { recentVideosStore } from '../lib/library';
import { Pressable } from '../components/Pressable';
import { Chips } from '../components/Chips';

// One-tap topics: typing on a car keyboard is slow, so most searches shouldn't need it.
// A value that is a channel handle (`@…`) opens that channel instead of searching.
const TOPICS = [
  { value: '@CazeTV', label: 'CazéTV' },
  { value: 'popüler müzik', label: 'Music' },
  { value: 'haber canlı yayın', label: 'Live news' },
  { value: 'çizgi film', label: 'Kids' },
  { value: 'belgesel', label: 'Documentaries' },
  { value: 'maç özetleri', label: 'Sports' },
  { value: 'komedi', label: 'Comedy' },
  { value: 'otomobil inceleme', label: 'Cars' },
  { value: 'lofi', label: 'Lo-fi' },
] as const;

// Survives leaving and re-entering the screen (the player is an overlay, but tabs unmount).
const memory: { query: string; results: YouTubeVideo[] | null } = { query: '', results: null };

export function YouTubeScreen() {
  const { play } = usePlayer();
  const history = recentVideosStore.use();
  const [query, setQuery] = useState(memory.query);
  const [results, setResults] = useState<YouTubeVideo[] | null>(memory.results);
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const searchSeq = useRef(0);

  const runSearch = async (text: string) => {
    const q = text.trim();
    if (!q) return;
    const seq = ++searchSeq.current;
    setQuery(q);
    setSuggestions([]);
    setLoading(true);
    setError(null);
    inputRef.current?.blur(); // dismiss the on-screen keyboard
    try {
      const list = isChannelHandle(q) ? await channelVideos(q) : await searchYouTube(q);
      if (seq !== searchSeq.current) return;
      memory.query = q;
      memory.results = list;
      setResults(list);
    } catch (e) {
      if (seq !== searchSeq.current) return;
      setError(e instanceof Error ? e.message : 'Search failed.');
    } finally {
      if (seq === searchSeq.current) setLoading(false);
    }
  };

  // Suggestions while typing (debounced; stale answers ignored).
  useEffect(() => {
    const q = query.trim();
    if (q.length < 2 || q === memory.query || document.activeElement !== inputRef.current) {
      setSuggestions([]);
      return;
    }
    let alive = true;
    const id = window.setTimeout(() => {
      void suggestYouTube(q).then((s) => alive && setSuggestions(s));
    }, 250);
    return () => {
      alive = false;
      window.clearTimeout(id);
    };
  }, [query]);

  const clear = () => {
    searchSeq.current++;
    memory.query = '';
    memory.results = null;
    setQuery('');
    setResults(null);
    setSuggestions([]);
    setError(null);
    setLoading(false);
  };

  const open = (video: YouTubeVideo, list: YouTubeVideo[]) => {
    const queue: MediaItem[] = list.map((v) => ({ kind: 'youtube', video: v }));
    play({ kind: 'youtube', video }, queue);
  };

  const showing = results ?? history;
  const activeTopic = TOPICS.find((t) => t.value === memory.query)?.value ?? null;

  return (
    <>
      <header className="shrink-0 space-y-2 px-4 pb-2 pt-3">
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void runSearch(query);
          }}
        >
          <label className="flex h-12 min-w-0 flex-1 items-center gap-2.5 rounded-full bg-white/[0.08] pl-4 pr-1 ring-1 ring-white/[0.06] focus-within:ring-white/40">
            <Search className="h-5 w-5 shrink-0 text-white/40" />
            <input
              ref={inputRef}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search YouTube"
              enterKeyHint="search"
              autoComplete="off"
              autoCorrect="off"
              spellCheck={false}
              className="h-full min-w-0 flex-1 bg-transparent text-base font-semibold text-white placeholder-white/35 outline-none"
            />
            {(query || results) && (
              <Pressable onPress={clear} aria-label="Clear search" className="grid h-10 w-10 shrink-0 place-items-center rounded-full text-white/60 active:bg-white/15">
                <X className="h-5 w-5" />
              </Pressable>
            )}
          </label>
          <button
            type="submit"
            className="h-12 shrink-0 rounded-full bg-beam px-6 text-sm font-extrabold text-black active:brightness-90"
          >
            Search
          </button>
        </form>
        {suggestions.length > 0 ? (
          <Chips
            options={suggestions.map((s) => ({ value: s, label: s }))}
            value={null}
            onChange={(s) => void runSearch(s)}
          />
        ) : (
          <Chips options={TOPICS} value={activeTopic} onChange={(q) => void runSearch(q)} />
        )}
      </header>

      <div className="scroll-area min-h-0 flex-1 px-4 pb-4">
        {error && (
          <div className="mb-3 flex items-center gap-3 rounded-2xl bg-red-500/15 px-4 py-3">
            <p className="min-w-0 flex-1 text-sm font-semibold text-red-200">{error}</p>
            <Pressable onPress={() => void runSearch(query)} className="h-10 shrink-0 rounded-full bg-white/15 px-4 text-sm font-bold active:bg-white/30">
              Retry
            </Pressable>
          </div>
        )}

        {loading ? (
          <div className="grid grid-cols-[repeat(auto-fill,minmax(12.5rem,1fr))] gap-3" aria-busy>
            {Array.from({ length: 8 }, (_, i) => (
              <div key={i} className="animate-pulse rounded-2xl bg-ink-800 p-2">
                <div className="aspect-video rounded-xl bg-white/[0.06]" />
                <div className="mx-1 mt-2.5 h-3 rounded bg-white/[0.08]" />
                <div className="mx-1 mb-1 mt-2 h-3 w-1/2 rounded bg-white/[0.05]" />
              </div>
            ))}
          </div>
        ) : showing.length > 0 ? (
          <>
            {!results && <h2 className="mb-2 px-1 text-xs font-extrabold uppercase tracking-wider text-white/40">Watch again</h2>}
            <div className="grid grid-cols-[repeat(auto-fill,minmax(12.5rem,1fr))] gap-3">
              {showing.map((v) => (
                <VideoCard key={v.videoId} video={v} onSelect={() => open(v, showing)} />
              ))}
            </div>
          </>
        ) : (
          <p className="px-6 py-10 text-center text-base font-medium text-white/40">
            {results ? 'No videos found. Try different words.' : 'Pick a topic above or search for something to watch.'}
          </p>
        )}
      </div>
    </>
  );
}

function VideoCard({ video, onSelect }: { video: YouTubeVideo; onSelect: () => void }) {
  return (
    <Pressable
      onPress={onSelect}
      aria-label={`Play ${video.title}`}
      className="block w-full rounded-2xl bg-ink-800 p-2 text-left ring-1 ring-white/[0.06] transition-colors active:bg-ink-600"
    >
      <div className="relative aspect-video w-full overflow-hidden rounded-xl bg-black/50">
        {video.thumbnail && (
          <img src={video.thumbnail} alt="" loading="lazy" decoding="async" draggable={false} className="h-full w-full object-cover" />
        )}
        {video.isLive ? (
          <span className="absolute bottom-1.5 right-1.5 rounded bg-red-600 px-1.5 py-0.5 text-[0.65rem] font-extrabold tracking-wide">LIVE</span>
        ) : (
          video.duration && (
            <span className="absolute bottom-1.5 right-1.5 rounded bg-black/80 px-1.5 py-0.5 text-[0.7rem] font-bold tabular-nums">
              {video.duration}
            </span>
          )
        )}
      </div>
      <h3 className="clamp-2 mx-1 mt-2 text-[0.9rem] font-bold leading-snug">{video.title}</h3>
      <p className="mx-1 mb-0.5 mt-1 truncate text-xs font-semibold text-white/45">
        {[video.channel, video.views].filter(Boolean).join(' · ')}
      </p>
    </Pressable>
  );
}
