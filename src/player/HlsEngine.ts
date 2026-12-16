import Hls from 'hls.js';
import type { StreamSpec } from '../data/types';
import type { RenderProfile } from '../lib/settings';
import { BaseEngine, type RenderTargets } from './engine';

/**
 * <video> engine — compatibility fallback for browsers without WebCodecs.
 * HLS goes through hls.js (or native HLS on Safari); plain files (the muxed
 * YouTube stream) are handed straight to the element.
 *
 * In the car this path only works while parked, which is why the canvas
 * engine is the default wherever it is available.
 */
export class HlsEngine extends BaseEngine {
  readonly kind = 'video' as const;
  readonly surface = 'video' as const;
  private hls: Hls | null = null;
  private video: HTMLVideoElement | null = null;
  private live = false;

  async load(stream: StreamSpec, targets: RenderTargets, profile: RenderProfile): Promise<void> {
    this.emit('loading');
    const video = targets.video;
    this.video = video;
    this.live = stream.live;
    video.playsInline = true;
    this.bindVideoEvents(video);

    if (!stream.hls) {
      // Separate audio can't be attached to a <video>; use the muxed file.
      video.src = stream.audioUrl ? (stream.progressiveUrl ?? stream.url) : stream.url;
      if (stream.startAt) {
        const at = stream.startAt;
        video.addEventListener('loadedmetadata', () => (video.currentTime = at), { once: true });
      }
      return;
    }
    if (!Hls.isSupported()) {
      if (video.canPlayType('application/vnd.apple.mpegurl')) {
        video.src = stream.url;
        return;
      }
      this.emit('error', { error: 'This browser cannot play live streams.' });
      return;
    }

    const hls = new Hls({
      // Conservative, broadly-compatible live config; generous retries.
      lowLatencyMode: false,
      backBufferLength: 30,
      manifestLoadingMaxRetry: 6,
      levelLoadingMaxRetry: 6,
      fragLoadingMaxRetry: 6,
      startPosition: stream.startAt ?? -1,
    });
    this.hls = hls;
    hls.on(Hls.Events.MANIFEST_PARSED, (_e, data) => {
      // Respect the display profile's height cap.
      let cap = -1;
      data.levels.forEach((level, i) => {
        if (!level.height || level.height <= profile.maxHeight) cap = Math.max(cap, i);
      });
      if (cap >= 0) hls.autoLevelCapping = cap;
    });
    let mediaRecoveries = 0;
    hls.on(Hls.Events.ERROR, (_evt, data) => {
      if (!data.fatal) return;
      if (data.type === Hls.ErrorTypes.NETWORK_ERROR && data.details !== Hls.ErrorDetails.MANIFEST_LOAD_ERROR) {
        hls.startLoad();
      } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR && mediaRecoveries++ < 3) {
        hls.recoverMediaError();
      } else {
        this.emit('error', { error: 'The stream could not be loaded.' });
      }
    });
    hls.loadSource(stream.url);
    hls.attachMedia(video);
  }

  private bindVideoEvents(video: HTMLVideoElement): void {
    video.onplaying = () => this.emit('playing', { height: video.videoHeight });
    video.onpause = () => {
      if (!video.ended) this.emit('paused');
    };
    video.onwaiting = () => this.emit('waiting');
    video.onended = () => this.emit('ended');
    video.ontimeupdate = () => {
      if (!this.live && Number.isFinite(video.duration)) {
        this.emit('time', { currentTime: video.currentTime, duration: video.duration });
      }
    };
    video.onerror = () => {
      if (!this.hls) this.emit('error', { error: 'This video could not be played.' });
    };
  }

  async play(): Promise<void> {
    try {
      await this.video?.play();
    } catch {
      this.emit('blocked');
    }
  }
  pause(): void {
    this.video?.pause();
  }
  seek(seconds: number): void {
    if (this.video && !this.live) this.video.currentTime = seconds;
  }
  setMuted(muted: boolean): void {
    if (this.video) this.video.muted = muted;
  }
  destroy(): void {
    this.hls?.destroy();
    this.hls = null;
    const video = this.video;
    if (video) {
      video.onplaying = video.onpause = video.onwaiting = video.onended = null;
      video.ontimeupdate = video.onerror = null;
      video.pause();
      video.removeAttribute('src');
      video.load();
      this.video = null;
    }
  }
}
