import { createStore } from './store';

export type ProfileSetting = 'auto' | 'tesla' | 'tesla-lite' | 'standard';
export type QualitySetting = 'auto' | 720 | 480 | 360;
export type EngineSetting = 'auto' | 'canvas' | 'video';

export interface Settings {
  profile: ProfileSetting;
  quality: QualitySetting;
  engine: EngineSetting;
}

export const settingsStore = createStore<Settings>('driveplay.settings', {
  profile: 'auto',
  quality: 'auto',
  engine: 'auto',
});

/** Tesla's browser identifies itself in the UA (`… Tesla/2026.x`). */
export const isTeslaBrowser =
  typeof navigator !== 'undefined' && /Tesla|QtCarBrowser/i.test(navigator.userAgent);

export const webCodecsAvailable =
  typeof VideoDecoder !== 'undefined' && typeof AudioContext !== 'undefined';

/**
 * What the playback pipeline is allowed to spend on this display.
 *
 * Decoding is the cheap part (hardware); what hurts an infotainment computer
 * is painting big frames at high frame rates. So the car profiles cap the
 * stream height we ask for, the canvas backing store, and the paint rate —
 * the same three levers sefirox.com's Tesla profiles use (720p/30 on Ryzen,
 * 540p/25 on Intel).
 */
export interface RenderProfile {
  name: 'tesla' | 'tesla-lite' | 'standard';
  /** Highest stream height to request. */
  maxHeight: number;
  /** Canvas backing-store height cap (null = native). */
  canvasMaxHeight: number | null;
  /** Paint-rate cap in fps (null = every frame). */
  maxFps: number | null;
  /** Low-latency, unsmoothed canvas (cheaper compositing in the car). */
  fastCanvas: boolean;
}

const PROFILES: Record<RenderProfile['name'], RenderProfile> = {
  tesla: { name: 'tesla', maxHeight: 720, canvasMaxHeight: 720, maxFps: 30, fastCanvas: true },
  'tesla-lite': { name: 'tesla-lite', maxHeight: 480, canvasMaxHeight: 540, maxFps: 25, fastCanvas: true },
  standard: { name: 'standard', maxHeight: 1080, canvasMaxHeight: null, maxFps: null, fastCanvas: false },
};

export function resolveProfile(s: Settings): RenderProfile {
  const name = s.profile === 'auto' ? (isTeslaBrowser ? 'tesla' : 'standard') : s.profile;
  const base = PROFILES[name];
  if (s.quality === 'auto') return base;
  return { ...base, maxHeight: Math.min(base.maxHeight, s.quality) };
}
