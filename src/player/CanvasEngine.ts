import {
  Input,
  UrlSource,
  ALL_FORMATS,
  VideoSampleSink,
  AudioBufferSink,
  type InputVideoTrack,
  type InputAudioTrack,
  type VideoSample,
} from 'mediabunny';
import type { StreamSpec } from '../data/types';
import type { RenderProfile } from '../lib/settings';
import { BaseEngine, type RenderTargets } from './engine';
import { chooseVariant, readPlaylist, type Variant } from './hlsPlaylist';
import { HlsLoader, network } from './hlsLoader';
import { retryFetch } from './retryFetch';

/**
 * Canvas engine — the in-car playback pipeline.
 *
 *   fetch (via proxy) → demux (mediabunny: HLS/MPEG-TS/fMP4/MP4/WebM)
 *     → WebCodecs decode → <canvas>          (video)
 *     → Web Audio buffer sources → speakers  (audio)
 *
 * Nothing here touches a <video> element, which is the element the car's
 * browser restricts. It is the architecture sefirox.com's unified player uses,
 * with these deliberate choices:
 *
 *  - The AudioContext clock is the master timeline. Pausing or rebuffering is
 *    `audioContext.suspend()`: the clock, the already-scheduled audio and the
 *    video all freeze together and resume in sync, with no re-anchoring.
 *  - Frames are painted from a small decoded queue on requestAnimationFrame;
 *    frames more than 150 ms late are dropped, and the paint rate and canvas
 *    size are capped by the display profile (the car's GPU pays per pixel).
 *  - Live streams start a few segments behind the live edge and the loader
 *    (hlsLoader.ts) keeps downloading ahead of the decoder, so there is always
 *    a segment in hand; stalls freeze and resume instead of skipping.
 *  - Quality follows the display, the decoder and the network: the variant is
 *    picked from the master playlist for the profile's height cap and the
 *    measured download speed, steps down when the decoder drops frames, the
 *    link is too slow or playback keeps rebuffering, and steps back up after a
 *    long healthy stretch.
 *  - Failures self-heal: restart at the live edge (or the same position),
 *    then switch to software decoding.
 */

const LATE_DROP = 0.15; // s — a frame this far behind the clock is discarded
const EARLY_OK = 0.02; // s — a frame may be shown this early
const FRAME_QUEUE = 14; // decoded frames held ahead of the clock
const START_FRAMES = 3; // frames needed before the clock starts / resumes
const AUDIO_AHEAD = 1.2; // s of audio scheduled ahead of the clock
const RESUME_AUDIO = 0.4; // s of scheduled audio needed to leave buffering
const LIVE_BACKOFF_SEGMENTS = 3; // start this many segments behind the live edge
const LIVE_WINDOW_SECONDS = 12; // ...and at least this far (asked of the proxy, enforced by the loader)
const STALL_RESTART_MS = 20_000;
const MAX_RESTARTS = 4;
const HEIGHT_STEPS = [1080, 720, 480, 360, 240];
const NET_HEADROOM = 0.75; // use at most this share of the measured download speed
const STEP_UP_AFTER_MS = 60_000; // healthy playback needed before trying a higher quality
const STEP_UP_LOCKOUT_MS = 180_000; // after stepping down, stay down at least this long

type Hardware = 'no-preference' | 'prefer-software';

export class CanvasEngine extends BaseEngine {
  readonly kind = 'canvas' as const;
  readonly surface = 'canvas' as const;

  private stream!: StreamSpec;
  private profile!: RenderProfile;
  private canvas!: HTMLCanvasElement;
  private g: CanvasRenderingContext2D | null = null;

  private audio: AudioContext | null = null;
  private gain: GainNode | null = null;
  private nodes = new Set<AudioBufferSourceNode>();

  /** Bumped on every (re)start and on destroy; stale async work checks it and exits. */
  private epoch = 0;
  private destroyed = false;
  private inputs: Input[] = [];
  private frames: VideoSample[] = [];
  private loader: HlsLoader | null = null;
  private variants: Variant[] | null = null;
  private variant: Variant | null = null;
  private rebuffers: number[] = []; // when playback had to stop for data (ms)
  private steppedDownAt = -Infinity;
  private steadySince = 0;

  // Timeline: media time = mediaAnchor + (audio.currentTime - ctxAnchor).
  private mediaAnchor = 0;
  private ctxAnchor = 0;
  private started = false;
  private zero = 0; // media timestamp shown as 0:00 (VOD)
  private duration: number | null = null;
  private live = false;

  private userPaused = false;
  private buffering = false;
  private bufferingSince = 0;
  private hasAudio = false;
  private audioReady = false;
  private audioEnded = false;
  private videoEnded = false;
  private audioUntil = 0;
  private lastFrameTs = 0;
  private lastPaint = 0;
  private ended = false;

  private muted = false;
  private hardware: Hardware = 'no-preference';
  private heightCap = 1080;
  private playingHeight = 0;
  private restarts = 0;
  private healthySince = 0;
  private painted = 0;
  /** rAF callbacks in the current health window (zero while the page isn't being displayed). */
  private rafTicks = 0;
  private dropped = 0;
  private overloadStrikes = 0;
  private pausedAt = 0;
  /** Where the current (re)start was asked to begin: null = the default. */
  private requestedAt: number | null = null;

  private raf = 0;
  private ticker = 0;
  private restartTimer = 0;

  async load(stream: StreamSpec, targets: RenderTargets, profile: RenderProfile): Promise<void> {
    this.stream = stream;
    this.profile = profile;
    this.heightCap = profile.maxHeight;
    this.canvas = targets.canvas;
    this.g = this.canvas.getContext('2d', { alpha: false, desynchronized: profile.fastCanvas });
    if (!this.g) throw new Error('Canvas is not available in this browser.');

    this.audio = new AudioContext({ latencyHint: 'playback' });
    this.gain = this.audio.createGain();
    this.gain.gain.value = this.muted ? 0 : 1;
    this.gain.connect(this.audio.destination);

    this.raf = requestAnimationFrame(this.paintLoop);
    this.rafTicks++;
    this.ticker = window.setInterval(this.tick, 200);
    await this.start(null);
  }

  /* ------------------------------------------------------------ pipeline */

  /** (Re)build the whole pipeline. `at` = media timestamp to start from, null = default. */
  private async start(at: number | null): Promise<void> {
    const epoch = ++this.epoch;
    this.requestedAt = at;
    this.teardownPipeline();
    this.emit('loading');

    try {
      const open = (url: string) => {
        const input = new Input({
          source: new UrlSource(url, {
            // A few quick retries, then let the engine-level recovery take over.
            getRetryDelay: (attempts) => (attempts < 4 ? Math.min(0.4 * 2 ** attempts, 3) : null),
            // HLS goes through the read-ahead loader; it holds the bytes, so the demuxer's own cache stays small.
            // Plain files get a fetch that retries the proxy's passing 403/5xx answers.
            ...(this.loader ? { fetchFn: this.loader.fetch, maxCacheSize: 8 * 1024 * 1024 } : { fetchFn: retryFetch }),
          }),
          formats: ALL_FORMATS,
          // Plain running timestamps: gaps/ad-break discontinuities are closed up.
          formatOptions: { hls: { offsetTimestampsByDateTime: false } },
        });
        this.inputs.push(input);
        return input;
      };

      // HLS: read the playlist ourselves, pick one variant for this display and
      // network, and hand the demuxer that media playlist through the loader.
      let videoUrl = this.stream.url;
      let knownHeight = 0;
      let trimmed = false;
      this.loader?.dispose();
      this.loader = null;
      this.variant = null;
      if (this.stream.hls) {
        const live = this.stream.live;
        const tail = (url: string) =>
          live && url.includes('/api/track/proxy?') ? `${url}&tail=${LIVE_WINDOW_SECONDS}` : url;
        const playlist = await readPlaylist(tail(this.stream.url)).catch(() => null);
        if (epoch !== this.epoch) return;
        if (playlist?.kind === 'master') {
          this.variants = playlist.variants;
          this.variant = chooseVariant(playlist.variants, this.heightCap, network.bps * NET_HEADROOM);
          videoUrl = this.variant.url;
          knownHeight = this.variant.height;
          trimmed = true;
        } else if (playlist?.kind === 'media') {
          videoUrl = tail(this.stream.url);
          trimmed = true;
        }
        this.loader = new HlsLoader(trimmed);
      }

      const videoInput = open(videoUrl);
      const videoTrack = await this.pickVideoTrack(videoInput);
      if (epoch !== this.epoch) return;
      if (!videoTrack) throw new Error('This stream has no video track.');
      if (!(await videoTrack.canDecode())) {
        throw new Error(`This display cannot decode the stream's video (${(await videoTrack.getCodec()) ?? 'unknown codec'}).`);
      }

      let audioTrack: InputAudioTrack | null = null;
      try {
        audioTrack = this.stream.audioUrl
          ? await open(this.stream.audioUrl).getPrimaryAudioTrack()
          : ((await videoTrack.getPrimaryPairableAudioTrack()) ?? (await videoInput.getPrimaryAudioTrack()));
        if (audioTrack && !(await audioTrack.canDecode())) audioTrack = null;
      } catch {
        audioTrack = null; // play silently rather than not at all
      }
      if (epoch !== this.epoch) return;

      this.live = this.stream.live || (await videoTrack.isLive());
      let startTs: number;
      if (this.live) {
        // Never ask for the first timestamp of a live playlist: DVR-style
        // playlists hold a day of segments and that would fetch the oldest one.
        this.duration = null;
        if (at !== null) {
          startTs = at;
        } else if (trimmed) {
          // The loader cut the playlist to its newest segments: its first one is where to start.
          startTs = await videoTrack.getFirstTimestamp();
        } else {
          const edge = await videoTrack.computeDuration({ skipLiveWait: true });
          const segment = (await videoTrack.getLiveRefreshInterval()) ?? 6;
          startTs = Math.max(0, edge - Math.min(LIVE_BACKOFF_SEGMENTS * segment, 20));
        }
      } else {
        const first = await videoTrack.getFirstTimestamp();
        this.zero = first;
        if (this.stream.duration) {
          this.duration = this.stream.duration;
        } else {
          // Measuring a long fragmented file walks it fragment by fragment
          // (tens of seconds on a film): never hold playback for that.
          this.duration = null;
          void videoInput
            .computeDuration([videoTrack])
            .then((end) => {
              if (epoch === this.epoch) this.duration = Math.max(0, end - first);
            })
            .catch(() => {});
        }
        startTs = at ?? first + Math.max(0, this.stream.startAt ?? 0);
      }
      if (epoch !== this.epoch) return;

      this.playingHeight = knownHeight || (await videoTrack.getCodedHeight().catch(() => 0));
      this.mediaAnchor = startTs;
      this.audioUntil = startTs;
      this.lastFrameTs = startTs;
      this.hasAudio = audioTrack !== null;

      void this.pumpVideo(videoTrack, startTs, epoch);
      if (audioTrack) void this.pumpAudio(audioTrack, startTs, epoch);
    } catch (err) {
      this.fail(err, epoch);
    }
  }

  /** Highest variant within the height cap (HLS master playlists expose one track per variant). */
  private async pickVideoTrack(input: Input): Promise<InputVideoTrack | null> {
    const tracks = await input.getVideoTracks();
    if (tracks.length <= 1) return tracks[0] ?? null;
    const infos = await Promise.all(
      tracks.map(async (track) => ({
        track,
        height: await track.getCodedHeight().catch(() => 0),
        bitrate: (await track.getBitrate().catch(() => null)) ?? 0,
      })),
    );
    const known = infos.filter((i) => i.height > 0);
    if (known.length === 0) {
      // No resolution info: take the middle of the bitrate ladder.
      const byRate = [...infos].sort((a, b) => a.bitrate - b.bitrate);
      return byRate[Math.floor((byRate.length - 1) / 2)].track;
    }
    const fits = known.filter((i) => i.height <= this.heightCap);
    const pool = fits.length ? fits : [known.reduce((a, b) => (b.height < a.height ? b : a))];
    pool.sort((a, b) => b.height - a.height || b.bitrate - a.bitrate);
    return pool[0].track;
  }

  private async pumpVideo(track: InputVideoTrack, startTs: number, epoch: number): Promise<void> {
    try {
      const sink = new VideoSampleSink(track, { hardwareAcceleration: this.hardware });
      for await (const sample of sink.samples(startTs)) {
        if (epoch !== this.epoch) {
          sample.close();
          return;
        }
        // Already too late to show (decoder catching up): skip it here rather
        // than queueing it, so catching up never depends on the paint loop.
        if (this.clockRunning() && sample.timestamp < this.now() - LATE_DROP) {
          this.dropped++;
          this.lastFrameTs = sample.timestamp;
          sample.close();
          continue;
        }
        this.frames.push(sample);
        // Back-pressure: the decoder idles while the queue is full.
        while (this.frames.length >= FRAME_QUEUE && epoch === this.epoch) {
          await sleep(12);
          this.pruneLate();
        }
      }
      if (epoch === this.epoch) this.videoEnded = true;
    } catch (err) {
      this.fail(err, epoch);
    }
  }

  private async pumpAudio(track: InputAudioTrack, startTs: number, epoch: number): Promise<void> {
    try {
      const sink = new AudioBufferSink(track);
      for await (const { buffer, timestamp, duration } of sink.buffers(startTs)) {
        if (epoch !== this.epoch) return;
        this.audioReady = true;
        // Hold the first buffer until the clock starts, then stay ~1 s ahead of it.
        while (epoch === this.epoch && (!this.started || timestamp - this.now() > AUDIO_AHEAD)) {
          await sleep(this.started ? 80 : 10);
        }
        const ctx = this.audio;
        if (epoch !== this.epoch || !ctx || !this.gain) return;

        const when = this.ctxAnchor + (timestamp - this.mediaAnchor);
        const t = ctx.currentTime;
        if (when + duration > t) {
          const node = ctx.createBufferSource();
          node.buffer = buffer;
          node.connect(this.gain);
          if (when >= t) node.start(when);
          else node.start(t, t - when); // partly late: play the remainder
          this.nodes.add(node);
          node.onended = () => this.nodes.delete(node);
        }
        this.audioUntil = Math.max(this.audioUntil, timestamp + duration);
      }
      if (epoch === this.epoch) this.audioEnded = true;
    } catch (err) {
      // Audio trouble must not take the picture down with it.
      if (epoch === this.epoch) {
        console.warn('[player] audio pipeline stopped:', err);
        this.hasAudio = false;
      }
    }
  }

  /* ---------------------------------------------------------------- clock */

  private now(): number {
    if (!this.started || !this.audio) return this.mediaAnchor;
    return this.mediaAnchor + (this.audio.currentTime - this.ctxAnchor);
  }

  private clockRunning(): boolean {
    return this.started && !this.userPaused && !this.buffering && this.audio?.state === 'running';
  }

  /**
   * Discard queued frames the clock has already passed. The paint loop does
   * this too, but it only runs while the page is being displayed; this keeps
   * video in step with audio when the browser pauses painting.
   */
  private pruneLate(): void {
    if (!this.clockRunning()) return;
    const limit = this.now() - LATE_DROP;
    while (this.frames.length > 1 && this.frames[0].timestamp < limit) {
      const stale = this.frames.shift()!;
      this.lastFrameTs = stale.timestamp;
      this.dropped++;
      stale.close();
    }
  }

  /** Starts playback as soon as enough is decoded. Called from both the paint loop and the watchdog. */
  private maybeBegin(): boolean {
    if (this.started) return true;
    const videoReady = this.frames.length >= START_FRAMES || (this.videoEnded && this.frames.length > 0);
    const audioReady = !this.hasAudio || this.audioReady || this.audioEnded;
    if (!videoReady || !audioReady) return false;
    this.begin();
    return true;
  }

  /** Start the clock once the first frames (and first audio) are in hand. */
  private begin(): void {
    const ctx = this.audio;
    if (!ctx) return;
    const first = this.frames[0];
    if (first) this.mediaAnchor = Math.max(this.mediaAnchor, first.timestamp);
    this.ctxAnchor = ctx.currentTime + 0.03;
    this.started = true;
    this.healthySince = performance.now();
    if (!this.steadySince) this.steadySince = this.healthySince;
    if (this.userPaused) {
      this.emit('paused');
      return;
    }
    void ctx.resume().catch(() => {});
    if (ctx.state === 'running') {
      this.emit('playing', { height: this.playingHeight });
    } else {
      // Autoplay policy: the clock can't run until the passenger taps.
      window.setTimeout(() => {
        if (this.audio === ctx && ctx.state !== 'running' && !this.userPaused && !this.destroyed) {
          this.emit('blocked');
        } else if (this.audio === ctx && !this.userPaused && !this.destroyed) {
          this.emit('playing', { height: this.playingHeight });
        }
      }, 350);
    }
  }

  /* ---------------------------------------------------------------- paint */

  private paintLoop = (): void => {
    if (this.destroyed) return;
    this.raf = requestAnimationFrame(this.paintLoop);
    this.rafTicks++;

    if (!this.started) {
      // Show the first frame immediately as a poster while audio spins up.
      if (!this.maybeBegin() && this.frames.length > 0 && this.lastPaint === 0) {
        this.draw(this.frames[0]);
        this.lastPaint = 1;
      }
      return;
    }
    if (this.userPaused || this.buffering) return;

    const t = this.now();
    let due: VideoSample | null = null;
    while (this.frames.length > 0 && this.frames[0].timestamp <= t + EARLY_OK) {
      if (due) {
        if (due.timestamp < t - LATE_DROP) this.dropped++;
        due.close();
      }
      due = this.frames.shift()!;
    }
    if (!due) return;

    this.lastFrameTs = due.timestamp;
    const nowMs = performance.now();
    const minGap = this.profile.maxFps ? 1000 / this.profile.maxFps - 1 : 0;
    if (due.timestamp < t - LATE_DROP) {
      this.dropped++;
    } else if (nowMs - this.lastPaint >= minGap) {
      this.draw(due);
      this.painted++;
      this.lastPaint = nowMs;
    }
    due.close();
  };

  private draw(sample: VideoSample): void {
    const g = this.g;
    if (!g) return;
    let w = sample.displayWidth;
    let h = sample.displayHeight;
    const cap = this.profile.canvasMaxHeight;
    if (cap && h > cap) {
      w = Math.round((w * cap) / h);
      h = cap;
    }
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
      g.imageSmoothingEnabled = !this.profile.fastCanvas;
    }
    sample.draw(g, 0, 0, w, h);
  }

  /* ------------------------------------------------- watchdog (5×/second) */

  private tick = (): void => {
    if (this.destroyed) return;
    if (!this.started) this.maybeBegin();
    if (!this.started || this.userPaused) return;
    this.pruneLate();
    const ctx = this.audio;
    if (!ctx) return;
    const t = this.now();
    const nowMs = performance.now();

    if (!this.live) {
      this.emit('time', { currentTime: Math.max(0, t - this.zero), duration: this.duration ?? undefined });
    }

    // End of a VOD.
    if (
      !this.ended &&
      this.videoEnded &&
      this.frames.length === 0 &&
      (!this.hasAudio || (this.audioEnded && t >= this.audioUntil))
    ) {
      this.ended = true;
      void ctx.suspend().catch(() => {});
      this.emit('ended');
      return;
    }
    if (this.ended) return;

    const audioAhead = this.audioUntil - t;
    const audioDry = this.hasAudio && !this.audioEnded && audioAhead < 0.03;
    const videoDry = !this.videoEnded && this.frames.length === 0 && t - this.lastFrameTs > 0.45;

    if (!this.buffering) {
      if (ctx.state === 'running' && (audioDry || videoDry)) {
        this.buffering = true;
        this.bufferingSince = nowMs;
        this.rebuffers.push(nowMs);
        void ctx.suspend().catch(() => {});
        this.emit('waiting');
      }
    } else {
      const audioOk = !this.hasAudio || this.audioEnded || audioAhead > RESUME_AUDIO;
      const videoOk = this.videoEnded || this.frames.length >= START_FRAMES;
      if (audioOk && videoOk) {
        this.buffering = false;
        // Frames that queued up behind the frozen clock are still on time.
        void ctx.resume().catch(() => {});
        this.emit('playing', { height: this.playingHeight });
      } else if (nowMs - this.bufferingSince > STALL_RESTART_MS) {
        this.recover(new Error('The stream stopped sending data.'));
      }
      return;
    }

    // Decoder overload: mostly-dropped frames for two windows in a row.
    if (nowMs - this.healthySince > 4000) {
      // Drops only mean "decoder too slow" while the browser is actually letting us paint.
      const displayed = !document.hidden && this.rafTicks > 60;
      const overloaded = displayed && this.dropped > 24 && this.dropped > this.painted;
      this.overloadStrikes = overloaded ? this.overloadStrikes + 1 : 0;
      if (this.painted > 40 && !overloaded) this.restarts = 0; // a healthy stretch clears the slate
      this.painted = 0;
      this.dropped = 0;
      this.rafTicks = 0;
      this.healthySince = nowMs;
      if (this.overloadStrikes >= 2) {
        this.overloadStrikes = 0;
        if (this.stepDown('decoder')) return;
      }
      this.adaptToNetwork(nowMs);
    }
  };

  /* -------------------------------------------------------------- quality */

  /** Restarts on the next lower variant. False when there is nothing lower. */
  private stepDown(reason: string): boolean {
    const current = this.variant?.height || this.playingHeight || this.heightCap;
    const lower = this.variants
      ? this.variants.map((v) => v.height).filter((h) => h > 0 && h < current).sort((a, b) => b - a)[0]
      : HEIGHT_STEPS.find((s) => s < current);
    if (!lower || !this.stream.hls) return false;
    console.info(`[player] quality ${current}p -> ${lower}p (${reason})`);
    this.heightCap = lower;
    this.steppedDownAt = performance.now();
    this.rebuffers = [];
    void this.start(this.live ? null : this.now());
    return true;
  }

  /** Called every few seconds of playback: follow the measured download speed. */
  private adaptToNetwork(nowMs: number): void {
    if (!this.variants || !this.variant || !this.stream.hls) return;
    this.rebuffers = this.rebuffers.filter((at) => nowMs - at < 45_000);
    if (this.rebuffers.length > 0) this.steadySince = nowMs;

    // Too slow for this variant (measured), or it keeps stalling: go down.
    const tooSlow = network.samples >= 2 && this.variant.bandwidth > 0 && network.bps < this.variant.bandwidth * 1.1;
    if ((tooSlow || this.rebuffers.length >= 2) && this.stepDown(tooSlow ? 'slow network' : 'rebuffering')) return;

    // Long healthy stretch and plenty of headroom: try the next one up.
    const limit = this.profile.maxHeight;
    if (
      this.heightCap < limit &&
      nowMs - this.steadySince > STEP_UP_AFTER_MS &&
      nowMs - this.steppedDownAt > STEP_UP_LOCKOUT_MS
    ) {
      const higher = this.variants
        .filter((v) => v.height > this.variant!.height && v.height <= limit && !v.hevc)
        .sort((a, b) => a.height - b.height || a.bandwidth - b.bandwidth)[0];
      if (higher && higher.bandwidth > 0 && network.bps * NET_HEADROOM > higher.bandwidth * 1.3) {
        console.info(`[player] quality ${this.variant.height}p -> ${higher.height}p (network allows)`);
        this.heightCap = higher.height;
        this.steadySince = nowMs;
        void this.start(this.live ? null : this.now());
      }
    }
  }

  /* ------------------------------------------------------------- recovery */

  private fail(err: unknown, epoch: number): void {
    if (epoch !== this.epoch || this.destroyed) return; // stale pipeline (incl. disposed inputs)
    this.recover(err);
  }

  private recover(err: unknown): void {
    const message = describe(err);
    this.restarts++;
    if (this.restarts > MAX_RESTARTS || /cannot decode|no video track/i.test(message)) {
      this.epoch++;
      this.teardownPipeline();
      this.emit('error', { error: message });
      return;
    }
    console.warn(`[player] recovering (${this.restarts}/${MAX_RESTARTS}):`, message);
    // Second attempt onwards: assume the hardware decoder is the problem.
    if (this.restarts >= 2) this.hardware = 'prefer-software';
    // Failed before the first frame (e.g. right after a seek): retry from where that start was headed.
    const resumeAt = this.live ? null : this.started ? this.now() : this.requestedAt;
    this.epoch++;
    this.teardownPipeline();
    this.emit('waiting');
    window.clearTimeout(this.restartTimer);
    this.restartTimer = window.setTimeout(
      () => {
        if (!this.destroyed) void this.start(resumeAt);
      },
      Math.min(600 * this.restarts, 2500),
    );
  }

  private teardownPipeline(): void {
    for (const f of this.frames) f.close();
    this.frames = [];
    for (const n of this.nodes) {
      n.onended = null;
      try {
        n.stop();
      } catch {
        /* not started */
      }
      n.disconnect();
    }
    this.nodes.clear();
    for (const input of this.inputs) {
      try {
        input.dispose();
      } catch {
        /* already disposed */
      }
    }
    this.inputs = [];
    this.started = false;
    this.buffering = false;
    this.audioReady = false;
    this.audioEnded = false;
    this.videoEnded = false;
    this.ended = false;
    this.lastPaint = 0;
    this.painted = 0;
    this.dropped = 0;
  }

  /** Snapshot of the pipeline for diagnostics. */
  stats() {
    return {
      t: +this.now().toFixed(2),
      started: this.started,
      buffering: this.buffering,
      paused: this.userPaused,
      ctx: this.audio?.state,
      frames: this.frames.length,
      audioAhead: +(this.audioUntil - this.now()).toFixed(2),
      videoLag: +(this.now() - this.lastFrameTs).toFixed(2),
      hasAudio: this.hasAudio,
      live: this.live,
      height: this.playingHeight,
      canvas: `${this.canvas.width}x${this.canvas.height}`,
      restarts: this.restarts,
      hardware: this.hardware,
      heightCap: this.heightCap,
      loader: this.loader?.stats(),
      painted: this.painted,
      dropped: this.dropped,
    };
  }

  /* ------------------------------------------------------------- controls */

  async play(): Promise<void> {
    const ctx = this.audio;
    if (!ctx || this.destroyed) return;
    const wasPaused = this.userPaused;
    this.userPaused = false;
    if (this.ended) {
      void this.start(this.zero);
      return;
    }
    // A live stream paused for a while has scrolled out of the playlist: rejoin live.
    if (wasPaused && this.live && this.started && performance.now() - this.pausedAt > 25_000) {
      void this.start(null);
      return;
    }
    if (!this.started || this.buffering) return;
    await ctx.resume().catch(() => {});
    if (ctx.state === 'running') this.emit('playing', { height: this.playingHeight });
  }

  pause(): void {
    this.userPaused = true;
    this.pausedAt = performance.now();
    void this.audio?.suspend().catch(() => {});
    this.emit('paused');
  }

  seek(seconds: number): void {
    if (this.live || this.destroyed) return;
    const target = this.zero + Math.max(0, Math.min(seconds, (this.duration ?? seconds) - 0.5));
    this.emit('time', { currentTime: target - this.zero, duration: this.duration ?? undefined });
    void this.start(target);
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    if (this.gain) this.gain.gain.value = muted ? 0 : 1;
  }

  destroy(): void {
    this.destroyed = true;
    this.epoch++;
    cancelAnimationFrame(this.raf);
    window.clearInterval(this.ticker);
    window.clearTimeout(this.restartTimer);
    this.teardownPipeline();
    this.loader?.dispose();
    this.loader = null;
    void this.audio?.close().catch(() => {});
    this.audio = null;
    this.gain = null;
  }
}

function describe(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  if (/fetch|network|Failed to|HTTP|status/i.test(raw)) return 'The stream could not be loaded.';
  if (/unsupported|format|cannot be read/i.test(raw)) return 'This stream is in a format the player cannot read.';
  return raw || 'Playback failed.';
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
