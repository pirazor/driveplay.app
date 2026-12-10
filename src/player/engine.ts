import type { EngineKind, StreamSpec } from '../data/types';
import type { RenderProfile } from '../lib/settings';

export type PlayerEvent =
  | 'loading' // fetching / preparing, nothing on screen yet
  | 'playing'
  | 'paused'
  | 'waiting' // stalled mid-playback, will resume by itself
  | 'blocked' // the browser wants a tap before it lets audio run
  | 'time'
  | 'ended'
  | 'error';

export interface PlayerEventPayload {
  error?: string;
  /** Position in seconds (VOD), relative to the start of the media. */
  currentTime?: number;
  /** Total length in seconds (VOD only). */
  duration?: number;
  /** Height of the stream actually playing. */
  height?: number;
}

export type PlayerListener = (event: PlayerEvent, payload?: PlayerEventPayload) => void;

/** Both surfaces are mounted; the engine paints into the one it owns. */
export interface RenderTargets {
  video: HTMLVideoElement;
  canvas: HTMLCanvasElement;
}

/**
 * Common surface every playback engine implements, so the React layer never
 * has to know whether frames come from WebCodecs → canvas or from a <video>.
 */
export interface PlaybackEngine {
  readonly kind: EngineKind;
  readonly surface: 'video' | 'canvas';
  load(stream: StreamSpec, targets: RenderTargets, profile: RenderProfile): Promise<void>;
  play(): Promise<void>;
  pause(): void;
  /** Seek to a position in seconds (VOD only; ignored on live). */
  seek(seconds: number): void;
  setMuted(muted: boolean): void;
  destroy(): void;
  on(listener: PlayerListener): () => void;
}

/** Small base that manages the listener set for concrete engines. */
export abstract class BaseEngine implements PlaybackEngine {
  abstract readonly kind: EngineKind;
  abstract readonly surface: 'video' | 'canvas';
  private listeners = new Set<PlayerListener>();

  abstract load(stream: StreamSpec, targets: RenderTargets, profile: RenderProfile): Promise<void>;
  abstract play(): Promise<void>;
  abstract pause(): void;
  abstract seek(seconds: number): void;
  abstract setMuted(muted: boolean): void;
  abstract destroy(): void;

  on(listener: PlayerListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  protected emit(event: PlayerEvent, payload?: PlayerEventPayload): void {
    this.listeners.forEach((l) => l(event, payload));
  }
}
