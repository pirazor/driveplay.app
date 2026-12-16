// Core domain types for the in-car media app.

/**
 * Which pipeline plays a stream.
 *  - `canvas`: fetch → demux (mediabunny) → WebCodecs decode → <canvas>, audio
 *              through Web Audio. The in-car path: it never touches a <video>
 *              element, which is what the car's browser restricts.
 *  - `video` : hls.js / native → <video>. Compatibility fallback for browsers
 *              without WebCodecs.
 */
export type EngineKind = 'canvas' | 'video';

export type ChannelStatus = 'up' | 'down' | 'unknown';

export interface Channel {
  id: string;
  name: string;
  group: string;
  /** Public HLS playlist for the broadcaster. */
  url: string;
  logo?: string;
  status?: ChannelStatus;
  /**
   * Handle of a YouTube channel (`@CazeTV`) shown as a TV channel: instead of
   * `url`, the backend plays whatever that channel is broadcasting right now,
   * or its latest finished broadcast when it is off air.
   */
  youtube?: string;
  /** For `youtube` channels: on air at the moment (from the backend). */
  live?: boolean;
}

export interface YouTubeVideo {
  videoId: string;
  title: string;
  channel: string;
  thumbnail: string;
  duration?: string;
  views?: string;
  isLive?: boolean;
}

/** Something the passenger picked to watch. */
export type MediaItem =
  | { kind: 'channel'; channel: Channel }
  | { kind: 'youtube'; video: YouTubeVideo };

/** A resolved, directly fetchable stream handed to a playback engine. */
export interface StreamSpec {
  /** HLS playlist, or a progressive / video-only media file. */
  url: string;
  /** Separate audio file (YouTube adaptive streams). */
  audioUrl?: string;
  /** Muxed file a plain <video> can play (YouTube 360p). */
  progressiveUrl?: string;
  hls: boolean;
  live: boolean;
  /** Length in seconds when already known (saves the player measuring it). */
  duration?: number;
  /** VOD: start here (seconds from the start) instead of at the beginning. */
  startAt?: number;
}

export const itemKey = (item: MediaItem): string =>
  item.kind === 'channel' ? `ch:${item.channel.id}` : `yt:${item.video.videoId}`;

export const itemTitle = (item: MediaItem): string =>
  item.kind === 'channel' ? item.channel.name : item.video.title;
