/**
 * Media Session bridge — lets the car's own media controls (steering-wheel
 * next / previous, play / pause) drive the player.
 *
 * The browser only routes those keys to a page that has an active media
 * element, and the canvas pipeline has none. So, like sefirox.com, we keep a
 * silent looping <audio> element alive while something is playing; it carries
 * the session's metadata and action handlers.
 */

interface Handlers {
  play: () => void;
  pause: () => void;
  next?: () => void;
  previous?: () => void;
}

let silent: HTMLAudioElement | null = null;

/** One second of 8-bit mono silence as a WAV blob URL. */
function silentWavUrl(): string {
  const rate = 8000;
  const buf = new ArrayBuffer(44 + rate);
  const v = new DataView(buf);
  const str = (o: number, s: string) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  str(0, 'RIFF');
  v.setUint32(4, 36 + rate, true);
  str(8, 'WAVEfmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, 1, true); // mono
  v.setUint32(24, rate, true);
  v.setUint32(28, rate, true);
  v.setUint16(32, 1, true);
  v.setUint16(34, 8, true);
  str(36, 'data');
  v.setUint32(40, rate, true);
  new Uint8Array(buf, 44).fill(128);
  return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
}

export function activateMediaSession(meta: { title: string; artist?: string; artwork?: string }, h: Handlers): void {
  if (!('mediaSession' in navigator)) return;
  try {
    if (!silent) {
      silent = new Audio(silentWavUrl());
      silent.loop = true;
      silent.volume = 0.001;
    }
    void silent.play().catch(() => {});

    navigator.mediaSession.metadata = new MediaMetadata({
      title: meta.title,
      artist: meta.artist ?? 'DrivePlay',
      artwork: meta.artwork ? [{ src: meta.artwork }] : [],
    });
    const set = (action: MediaSessionAction, fn?: () => void) => {
      try {
        navigator.mediaSession.setActionHandler(action, fn ?? null);
      } catch {
        /* action not supported here */
      }
    };
    set('play', h.play);
    set('pause', h.pause);
    set('nexttrack', h.next);
    set('previoustrack', h.previous);
  } catch {
    /* media session is a nicety; never let it break playback */
  }
}

export function setMediaSessionPlaying(playing: boolean): void {
  if (!('mediaSession' in navigator)) return;
  try {
    navigator.mediaSession.playbackState = playing ? 'playing' : 'paused';
  } catch {
    /* ignore */
  }
}

export function releaseMediaSession(): void {
  silent?.pause();
  if (!('mediaSession' in navigator)) return;
  try {
    navigator.mediaSession.metadata = null;
    navigator.mediaSession.playbackState = 'none';
  } catch {
    /* ignore */
  }
}
