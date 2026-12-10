import type { EngineKind } from '../data/types';
import { webCodecsAvailable, type EngineSetting } from '../lib/settings';
import type { PlaybackEngine } from './engine';

/**
 * Canvas (WebCodecs) wherever the browser has it — that is the pipeline that
 * keeps working in the car — and <video> otherwise or when explicitly chosen.
 */
export function chooseEngine(setting: EngineSetting): EngineKind {
  if (setting === 'video') return 'video';
  return webCodecsAvailable ? 'canvas' : 'video';
}

// The engines (demuxer, hls.js) are most of the bundle, so they load as their
// own chunks: the channel grid appears first, on a slow mobile link too.
const loadCanvas = () => import('./CanvasEngine');
const loadVideo = () => import('./HlsEngine');

export async function createEngine(kind: EngineKind): Promise<PlaybackEngine> {
  if (kind === 'canvas') return new (await loadCanvas()).CanvasEngine();
  return new (await loadVideo()).HlsEngine();
}

/** Fetch the engine code ahead of the first tap. */
export function preloadEngine(setting: EngineSetting): void {
  void (chooseEngine(setting) === 'canvas' ? loadCanvas() : loadVideo()).catch(() => {
    /* offline or mid-deploy: the real load will report it */
  });
}
