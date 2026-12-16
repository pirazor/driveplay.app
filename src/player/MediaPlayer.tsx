import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import {
  ArrowLeft,
  Pause,
  Play,
  Volume2,
  VolumeX,
  Maximize2,
  Minimize2,
  SkipBack,
  SkipForward,
  ListVideo,
  RotateCcw,
  AlertTriangle,
  X,
} from 'lucide-react';
import { itemKey, itemTitle, type EngineKind, type MediaItem, type StreamSpec } from '../data/types';
import { resolveProfile, settingsStore } from '../lib/settings';
import { rememberChannel, rememberVideo } from '../lib/library';
import { activateMediaSession, releaseMediaSession, setMediaSessionPlaying } from '../lib/mediaSession';
import { Pressable } from '../components/Pressable';
import { ChannelLogo } from '../components/ChannelLogo';
import type { PlaybackEngine } from './engine';
import { chooseEngine, createEngine } from './createEngine';
import { BackendError, channelStream, prefetchYouTube, resolveYouTube, resolveYouTubeChannel } from './proxyClient';

interface Props {
  item: MediaItem;
  queue: MediaItem[];
  onSelect: (item: MediaItem) => void;
  onStep: (delta: 1 | -1) => void;
  onBack: () => void;
}

type Status = 'resolving' | 'loading' | 'playing' | 'paused' | 'waiting' | 'blocked' | 'ended' | 'error' | 'embed';

const HIDE_AFTER_MS = 4000;

/**
 * Automatic recovery. A stream that fails is resolved again (fresh URLs for
 * YouTube) and restarted where it was, with these pauses between attempts:
 * about a minute and a half of trying before the passenger sees an error.
 * Time spent offline (a tunnel) does not count against it.
 */
const RECOVERY_DELAYS_MS = [800, 1500, 3000, 5000, 8000, 10_000, 15_000, 15_000, 15_000];
/** A broadcaster that keeps failing is most likely off the air: give up sooner. */
const BROADCAST_ATTEMPTS = 1;
/** Playing this long means the last trouble is over: the next failure starts the count again. */
const HEALTHY_MS = 20_000;

type Failure = { message: string; code?: string };

/** Failures that retrying cannot fix: show them at once. */
function isPermanent(f: Failure): boolean {
  if (f.code && ['off_air', 'geo_blocked', 'restricted', 'unavailable'].includes(f.code)) return true;
  const http = /^http_(\d+)$/.exec(f.code ?? '');
  if (http && Number(http[1]) >= 400 && Number(http[1]) < 500 && !['408', '429'].includes(http[1])) return true;
  return /cannot decode|cannot play live|cannot read|no video track/i.test(f.message);
}

/**
 * The player surface: mounts a <canvas> (in-car pipeline) and a <video>
 * (compatibility), resolves the picked item to a stream, runs the engine and
 * draws passenger-sized controls on top.
 */
export function MediaPlayer({ item, queue, onSelect, onStep, onBack }: Props) {
  const rootRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const engineRef = useRef<PlaybackEngine | null>(null);

  const [status, setStatus] = useState<Status>('loading');
  const [error, setError] = useState<Failure | null>(null);
  /** Set while the player is recovering by itself: shown as "Reconnecting…", not as an error. */
  const [recovering, setRecovering] = useState(false);
  const [surface, setSurface] = useState<'canvas' | 'video'>('canvas');
  const [forcedKind, setForcedKind] = useState<EngineKind | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [muted, setMuted] = useState(false);
  const [time, setTime] = useState<{ current: number; duration: number } | null>(null);
  const [height, setHeight] = useState<number | null>(null);
  const [chrome, setChrome] = useState(true);
  const [listOpen, setListOpen] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const hideTimer = useRef(0);
  const mutedRef = useRef(false);
  /** Recovery state for the current item (reset when the item changes). */
  const failuresRef = useRef(0);
  const healthySinceRef = useRef<number | null>(null);
  const positionRef = useRef<number | null>(null);
  const freshRef = useRef(false);

  const key = itemKey(item);
  const isChannel = item.kind === 'channel';
  /** A YouTube channel shown as a TV channel: the backend picks what it is showing. */
  const tubeChannel = item.kind === 'channel' ? item.channel.youtube : undefined;
  const [showing, setShowing] = useState<{ title: string; live: boolean } | null>(null);
  const title = itemTitle(item);
  const subtitle = showing?.title ?? (isChannel ? item.channel.group : item.video.channel);
  const live = isChannel ? (tubeChannel ? Boolean(showing?.live) : true) : Boolean(item.video.isLive);
  const canStep = queue.length > 1;

  // A new item starts from the default engine again.
  useEffect(() => {
    setForcedKind(null);
    setListOpen(false);
    setRecovering(false);
    setShowing(null);
    failuresRef.current = 0;
    positionRef.current = null;
    freshRef.current = false;
  }, [key]);

  /* ------------------------------------------------------ engine lifecycle */
  useEffect(() => {
    const video = videoRef.current;
    const canvas = canvasRef.current;
    if (!video || !canvas) return;

    let cancelled = false;
    let engine: PlaybackEngine | null = null;
    let off = () => {};
    let retryTimer = 0;
    const onOnline = () => {
      window.clearTimeout(retryTimer);
      setAttempt((a) => a + 1);
    };

    // A recovery attempt carries on where playback was, with fresh stream URLs.
    const fresh = freshRef.current;
    freshRef.current = false;
    const resumeAt = positionRef.current;
    healthySinceRef.current = null;
    setError(null);
    if (resumeAt === null) setTime(null);
    setHeight(null);
    setStatus(isChannel && !tubeChannel ? 'loading' : 'resolving');

    const settings = settingsStore.get();
    const profile = resolveProfile(settings);
    const kind = forcedKind ?? chooseEngine(settings.engine);
    const broadcast = isChannel && !tubeChannel;

    /** Something went wrong: try again by ourselves, or (when that can't help) say so. */
    const handleFailure = (failure: Failure) => {
      if (cancelled) return;
      // The canvas pipeline can't handle this stream on this device: fall back once.
      if (kind === 'canvas' && !failure.code && /cannot decode|not available|cannot read/i.test(failure.message)) {
        setForcedKind('video');
        return;
      }
      const healthy = healthySinceRef.current;
      if (healthy !== null && performance.now() - healthy > HEALTHY_MS) failuresRef.current = 0;
      const limit = broadcast ? BROADCAST_ATTEMPTS : RECOVERY_DELAYS_MS.length;
      if (isPermanent(failure) || failuresRef.current >= limit) {
        console.warn('[player] giving up:', failure.message, failure.code ?? '');
        setRecovering(false);
        setError(failure);
        setStatus('error');
        return;
      }
      const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
      console.warn(`[player] recovering (attempt ${failuresRef.current + 1}${offline ? ', offline' : ''}):`, failure.message);
      // No connection (a tunnel, a dead zone): wait for it without using up attempts.
      if (!offline) failuresRef.current++;
      const delay = RECOVERY_DELAYS_MS[Math.max(0, failuresRef.current - 1)];
      freshRef.current = true;
      setRecovering(true);
      setStatus('waiting');
      // The failed pipeline is done; the next attempt builds a new one.
      off();
      engine?.destroy();
      engine = null;
      engineRef.current = null;
      if (offline) window.addEventListener('online', onOnline, { once: true });
      retryTimer = window.setTimeout(() => setAttempt((a) => a + 1), offline ? 15_000 : delay);
    };

    (async () => {
      // The engine code loads while the stream is being resolved.
      const engineReady = createEngine(kind);
      engineReady.catch(() => {});
      let stream: StreamSpec;
      if (item.kind === 'channel' && item.channel.youtube) {
        rememberChannel(item.channel.id);
        const resolved = await resolveYouTubeChannel(item.channel.youtube, { ...profile, fresh });
        stream = resolved.stream;
        if (!cancelled) setShowing({ title: resolved.title, live: stream.live });
      } else if (item.kind === 'channel') {
        stream = channelStream(item.channel);
        rememberChannel(item.channel.id);
      } else {
        const resolved = await resolveYouTube(item.video.videoId, { ...profile, fresh });
        stream = resolved.stream;
        rememberVideo(item.video);
      }
      if (cancelled) return;
      if (resumeAt !== null && !stream.live) stream = { ...stream, startAt: resumeAt };
      setStatus('loading');

      const created = await engineReady;
      if (cancelled) return;
      engine = created;
      engineRef.current = engine;
      if (import.meta.env.DEV) (window as unknown as { __engine?: PlaybackEngine }).__engine = engine;
      setSurface(engine.surface);
      engine.setMuted(mutedRef.current);

      off = engine.on((evt, payload) => {
        if (cancelled) return;
        switch (evt) {
          case 'time':
            if (payload?.currentTime !== undefined) positionRef.current = payload.currentTime;
            if (payload?.duration) setTime({ current: payload.currentTime ?? 0, duration: payload.duration });
            break;
          case 'playing':
            if (payload?.height) setHeight(payload.height);
            healthySinceRef.current ??= performance.now();
            setRecovering(false);
            setStatus('playing');
            break;
          case 'ended':
            positionRef.current = null;
            setStatus('ended');
            break;
          case 'loading':
            setStatus((s) => (s === 'playing' || s === 'waiting' ? 'waiting' : 'loading'));
            break;
          case 'error':
            handleFailure({ message: payload?.error ?? 'Playback failed.' });
            break;
          default:
            setStatus(evt);
        }
      });

      await engine.load(stream, { video, canvas }, profile);
      if (!cancelled) await engine.play();
    })().catch((e) => {
      handleFailure({
        message: e instanceof Error ? e.message : 'Could not start playback.',
        code: e instanceof BackendError ? e.code : undefined,
      });
    });

    return () => {
      cancelled = true;
      window.clearTimeout(retryTimer);
      window.removeEventListener('online', onOnline);
      off();
      engine?.destroy();
      engineRef.current = null;
    };
    // `item` is represented by `key`; re-running on identity changes would restart playback.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, attempt, forcedKind]);

  /* --------------------------------------------------------------- actions */
  const retry = useCallback(() => {
    failuresRef.current = 0;
    freshRef.current = true;
    setForcedKind(null);
    setAttempt((a) => a + 1);
  }, []);

  const togglePlay = useCallback(() => {
    if (status === 'error') return retry();
    const e = engineRef.current;
    if (!e) return;
    if (status === 'playing' || status === 'waiting') e.pause();
    else void e.play();
  }, [status, retry]);

  const toggleMute = () => {
    const next = !muted;
    mutedRef.current = next;
    setMuted(next);
    engineRef.current?.setMuted(next);
  };

  const toggleFullscreen = () => {
    const doc = document as Document & { webkitFullscreenElement?: Element; webkitExitFullscreen?: () => void };
    const el = rootRef.current as (HTMLDivElement & { webkitRequestFullscreen?: () => void }) | null;
    if (!el) return;
    if (doc.fullscreenElement || doc.webkitFullscreenElement) {
      void (doc.exitFullscreen?.() ?? doc.webkitExitFullscreen?.());
    } else {
      const req = el.requestFullscreen?.() ?? el.webkitRequestFullscreen?.();
      if (req instanceof Promise) req.catch(() => {});
    }
  };

  useEffect(() => {
    const onChange = () => setFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', onChange);
    return () => document.removeEventListener('fullscreenchange', onChange);
  }, []);

  /* ------------------------------------------------- chrome show / auto-hide */
  const showChrome = useCallback(() => {
    setChrome(true);
    window.clearTimeout(hideTimer.current);
    hideTimer.current = window.setTimeout(() => setChrome(false), HIDE_AFTER_MS);
  }, []);
  useEffect(() => {
    showChrome();
    return () => window.clearTimeout(hideTimer.current);
  }, [showChrome, key]);

  const chromeVisible = chrome || status !== 'playing' || listOpen;
  const onSurfaceTap = () => {
    if (listOpen) setListOpen(false);
    else if (chromeVisible && status === 'playing') setChrome(false);
    else showChrome();
  };

  /* --------------------------------------- car media keys + keyboard + focus */
  useEffect(() => {
    if (status === 'embed') {
      releaseMediaSession();
      return;
    }
    activateMediaSession(
      { title, artist: subtitle, artwork: isChannel ? item.channel.logo : item.video.thumbnail },
      {
        play: () => void engineRef.current?.play(),
        pause: () => engineRef.current?.pause(),
        next: canStep ? () => onStep(1) : undefined,
        previous: canStep ? () => onStep(-1) : undefined,
      },
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, subtitle, canStep, onStep, status === 'embed']);
  useEffect(() => setMediaSessionPlaying(status === 'playing'), [status]);
  useEffect(() => releaseMediaSession, []);

  // Once a video is playing, get the next one in the queue extracted so that
  // "next" starts quickly.
  const playing = status === 'playing';
  useEffect(() => {
    if (!playing || item.kind !== 'youtube') return;
    const at = queue.findIndex((q) => q.kind === 'youtube' && q.video.videoId === item.video.videoId);
    const next = queue.length > 1 ? queue[(at + 1) % queue.length] : undefined;
    if (!next || next.kind !== 'youtube' || next.video.videoId === item.video.videoId) return;
    const id = window.setTimeout(() => prefetchYouTube(next.video.videoId), 4000);
    return () => window.clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playing, key]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onBack();
      else if (e.key === ' ') {
        e.preventDefault();
        togglePlay();
      } else if (e.key === 'ArrowRight' && canStep) onStep(1);
      else if (e.key === 'ArrowLeft' && canStep) onStep(-1);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onBack, onStep, togglePlay, canStep]);

  // Coming back to the tab: make sure playback is running again.
  useEffect(() => {
    const onVisible = () => {
      if (!document.hidden && (status === 'playing' || status === 'waiting')) void engineRef.current?.play();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [status]);

  /* ------------------------------------------------------------------ view */
  const busy = status === 'resolving' || status === 'loading' || status === 'waiting';
  const showBigPlay = status === 'paused' || status === 'blocked' || status === 'ended';
  const round =
    'grid h-[3.25rem] w-[3.25rem] shrink-0 place-items-center rounded-full bg-white/[0.14] text-white backdrop-blur-sm transition-colors active:bg-white/30 disabled:opacity-30';

  return (
    <div ref={rootRef} className="relative h-full w-full overflow-hidden bg-black text-white">
      <video
        ref={videoRef}
        className="absolute inset-0 h-full w-full object-contain"
        style={{ display: surface === 'video' && status !== 'embed' ? 'block' : 'none' }}
        playsInline
      />
      <canvas
        ref={canvasRef}
        className="absolute inset-0 h-full w-full object-contain"
        style={{ display: surface === 'canvas' && status !== 'embed' ? 'block' : 'none' }}
      />
      {status === 'embed' && item.kind === 'youtube' && (
        <iframe
          className="absolute inset-0 h-full w-full border-0"
          src={`https://www.youtube-nocookie.com/embed/${item.video.videoId}?autoplay=1&rel=0&playsinline=1`}
          title={title}
          allow="autoplay; encrypted-media; fullscreen; picture-in-picture"
          referrerPolicy="strict-origin-when-cross-origin"
          allowFullScreen
        />
      )}

      {/* Tap layer: toggles the controls (never pauses by accident). */}
      {status !== 'embed' && (
        <Pressable onPress={onSurfaceTap} aria-label="Show or hide controls" className="absolute inset-0 cursor-default" >
          <span />
        </Pressable>
      )}

      {/* Busy indicator */}
      {busy && !error && (
        <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-3">
          <div
            className="h-11 w-11 rounded-full border-[3px] border-white/20 border-t-white"
            style={{ animation: 'spin-slow 0.9s linear infinite' }}
          />
          <p className="rounded-full bg-black/50 px-3 py-1 text-sm font-medium text-white/80">
            {recovering
              ? 'Reconnecting…'
              : status === 'resolving'
                ? 'Finding the stream…'
                : status === 'waiting'
                  ? 'Buffering…'
                  : 'Starting…'}
          </p>
        </div>
      )}

      {/* Big play (paused / needs a tap / ended) */}
      {showBigPlay && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
          <Pressable
            onPress={togglePlay}
            aria-label={status === 'ended' ? 'Play again' : 'Play'}
            className="pointer-events-auto grid h-20 w-20 place-items-center rounded-full bg-white text-black shadow-2xl transition-transform active:scale-95"
          >
            {status === 'ended' ? <RotateCcw className="h-8 w-8" /> : <Play className="h-9 w-9 translate-x-0.5" fill="currentColor" />}
          </Pressable>
        </div>
      )}

      {/* Error panel */}
      {status === 'error' && error && (
        <div className="absolute inset-0 flex items-center justify-center bg-black/70 p-4">
          <div className="flex max-h-full w-full max-w-[26rem] flex-col items-center gap-3 overflow-hidden rounded-3xl bg-ink-800 p-5 text-center">
            <AlertTriangle className="h-8 w-8 shrink-0 text-beam" />
            <p className="text-base font-semibold leading-snug">
              {isChannel ? `${title} isn't available right now` : "This video couldn't be played"}
            </p>
            <p className="clamp-2 text-sm leading-snug text-white/55">{explain(error, isChannel && !tubeChannel, !isChannel)}</p>
            <div className="flex flex-wrap justify-center gap-2 pt-1">
              <Pressable onPress={retry} className="h-12 rounded-full bg-white px-6 text-sm font-bold text-black active:bg-white/80">
                Try again
              </Pressable>
              {!isChannel && (
                <Pressable
                  onPress={() => setStatus('embed')}
                  className="h-12 rounded-full bg-white/[0.14] px-5 text-sm font-semibold active:bg-white/25"
                >
                  YouTube player (parked)
                </Pressable>
              )}
              {isChannel && canStep && (
                <Pressable
                  onPress={() => onStep(1)}
                  className="h-12 rounded-full bg-white/[0.14] px-5 text-sm font-semibold active:bg-white/25"
                >
                  Next channel
                </Pressable>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Top bar */}
      <div
        className={`absolute inset-x-0 top-0 flex items-center gap-3 bg-gradient-to-b from-black/85 to-transparent px-4 pb-8 pt-3 transition-opacity duration-200 ${
          chromeVisible ? 'opacity-100' : 'pointer-events-none opacity-0'
        }`}
      >
        <Pressable onPress={onBack} aria-label="Back" className={round}>
          <ArrowLeft className="h-6 w-6" />
        </Pressable>
        {isChannel && <ChannelLogo channel={item.channel} className="h-10 w-14 shrink-0 rounded-lg bg-white/10 p-1" />}
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-lg font-bold leading-tight">{title}</h2>
          {subtitle && <p className="truncate text-sm leading-tight text-white/55">{subtitle}</p>}
        </div>
        {height ? (
          <span className="shrink-0 rounded-md bg-white/[0.14] px-2 py-1 text-xs font-bold tabular-nums text-white/75">{height}p</span>
        ) : null}
        {live && (
          <span className="flex shrink-0 items-center gap-1.5 rounded-md bg-red-600 px-2 py-1 text-xs font-extrabold tracking-wide">
            <span className="h-1.5 w-1.5 rounded-full bg-white" /> LIVE
          </span>
        )}
      </div>

      {/* Bottom bar */}
      {status !== 'embed' && (
        <div
          className={`absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/85 to-transparent px-4 pb-3 pt-8 transition-opacity duration-200 ${
            chromeVisible ? 'opacity-100' : 'pointer-events-none opacity-0'
          }`}
        >
          {time && time.duration > 0 && (
            <SeekBar
              current={time.current}
              duration={time.duration}
              onSeek={(s) => {
                engineRef.current?.seek(s);
                showChrome();
              }}
            />
          )}
          <div className="flex items-center gap-2.5">
            <Pressable onPress={() => onStep(-1)} disabled={!canStep} aria-label="Previous" className={round}>
              <SkipBack className="h-5 w-5" fill="currentColor" />
            </Pressable>
            <Pressable
              onPress={togglePlay}
              aria-label={status === 'playing' ? 'Pause' : 'Play'}
              className="grid h-14 w-14 shrink-0 place-items-center rounded-full bg-white text-black transition-transform active:scale-95"
            >
              {status === 'playing' || status === 'waiting' ? (
                <Pause className="h-6 w-6" fill="currentColor" />
              ) : (
                <Play className="h-6 w-6 translate-x-0.5" fill="currentColor" />
              )}
            </Pressable>
            <Pressable onPress={() => onStep(1)} disabled={!canStep} aria-label="Next" className={round}>
              <SkipForward className="h-5 w-5" fill="currentColor" />
            </Pressable>
            {time && time.duration > 0 && (
              <span className="ml-1 truncate text-sm font-semibold tabular-nums text-white/75">
                {clock(time.current)} / {clock(time.duration)}
              </span>
            )}
            <div className="ml-auto flex items-center gap-2.5">
              <Pressable onPress={toggleMute} aria-label={muted ? 'Unmute' : 'Mute'} className={round}>
                {muted ? <VolumeX className="h-5 w-5" /> : <Volume2 className="h-5 w-5" />}
              </Pressable>
              {canStep && (
                <Pressable onPress={() => setListOpen((o) => !o)} aria-label="Up next" className={round}>
                  <ListVideo className="h-5 w-5" />
                </Pressable>
              )}
              <Pressable onPress={toggleFullscreen} aria-label="Fullscreen" className={round}>
                {fullscreen ? <Minimize2 className="h-5 w-5" /> : <Maximize2 className="h-5 w-5" />}
              </Pressable>
            </div>
          </div>
        </div>
      )}

      {/* Queue drawer */}
      {listOpen && (
        <aside className="absolute inset-y-0 right-0 flex w-[17rem] max-w-[80%] flex-col bg-ink-900/95 shadow-2xl backdrop-blur">
          <div className="flex shrink-0 items-center justify-between py-2 pl-4 pr-2">
            <h3 className="text-sm font-bold uppercase tracking-wider text-white/50">{isChannel ? 'Channels' : 'Up next'}</h3>
            <Pressable onPress={() => setListOpen(false)} aria-label="Close list" className="grid h-11 w-11 place-items-center rounded-full active:bg-white/15">
              <X className="h-5 w-5" />
            </Pressable>
          </div>
          <div className="scroll-area min-h-0 flex-1 px-2 pb-2">
            {queue.map((q) => {
              const active = itemKey(q) === key;
              return (
                <Pressable
                  key={itemKey(q)}
                  onPress={() => onSelect(q)}
                  className={`flex w-full items-center gap-3 rounded-xl p-2 text-left ${active ? 'bg-white/15' : 'active:bg-white/10'}`}
                >
                  {q.kind === 'channel' ? (
                    <ChannelLogo channel={q.channel} className="h-9 w-14 shrink-0 rounded-md bg-white/10 p-1" />
                  ) : (
                    <img src={q.video.thumbnail} alt="" className="h-9 w-16 shrink-0 rounded-md object-cover" loading="lazy" />
                  )}
                  <span className={`clamp-2 text-sm leading-tight ${active ? 'font-bold' : 'font-medium text-white/80'}`}>
                    {itemTitle(q)}
                  </span>
                </Pressable>
              );
            })}
          </div>
        </aside>
      )}
    </div>
  );
}

/** Seek bar with a finger-sized hit area; commits on release. */
function SeekBar({ current, duration, onSeek }: { current: number; duration: number; onSeek: (s: number) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<number | null>(null);

  const fraction = (e: ReactPointerEvent) => {
    const r = ref.current!.getBoundingClientRect();
    return Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
  };
  const shown = drag ?? Math.min(1, current / duration);

  return (
    <div
      ref={ref}
      className="relative mb-1 flex h-10 cursor-pointer touch-none items-center"
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        setDrag(fraction(e));
      }}
      onPointerMove={(e) => drag !== null && setDrag(fraction(e))}
      onPointerUp={(e) => {
        if (drag === null) return;
        onSeek(fraction(e) * duration);
        setDrag(null);
      }}
      onPointerCancel={() => setDrag(null)}
    >
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/25">
        <div className="h-full rounded-full bg-beam" style={{ width: `${shown * 100}%` }} />
      </div>
      <div
        className="absolute h-4 w-4 -translate-x-1/2 rounded-full bg-white shadow"
        style={{ left: `${shown * 100}%` }}
      />
      {drag !== null && (
        <span
          className="absolute -top-5 -translate-x-1/2 rounded bg-black/80 px-1.5 py-0.5 text-xs font-bold tabular-nums"
          style={{ left: `${shown * 100}%` }}
        >
          {clock(drag * duration)}
        </span>
      )}
    </div>
  );
}

/** Turns a failure into one sentence a passenger can act on. */
function explain(error: { message: string; code?: string }, isBroadcast: boolean, canEmbed: boolean): string {
  if (isBroadcast) return 'The broadcaster is not sending this stream to us at the moment. Try another channel.';
  const fallback = canEmbed ? 'Try again, or use the YouTube player while parked.' : 'Try again in a moment.';
  switch (error.code) {
    case 'off_air':
      return 'This channel has no broadcast to show at the moment. Try again later.';
    case 'geo_blocked':
      return 'YouTube only shows this one inside its home country.';
    case 'bot_check':
      return `YouTube asked our server to sign in for this one. ${fallback}`;
    case 'restricted':
      return 'This video is age- or region-restricted.';
    case 'unavailable':
      return 'This video is private or no longer available.';
    case 'timeout':
      return 'YouTube took too long to answer. Try again.';
    default:
      if (/server|reach|network|fetch/i.test(error.message)) {
        return 'The media server could not be reached. Check the connection and try again.';
      }
      if (/could not be loaded|stopped sending/i.test(error.message)) {
        return `The connection to this video kept dropping. ${fallback}`;
      }
      return `YouTube did not return a playable stream. ${fallback}`;
  }
}

function clock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}
