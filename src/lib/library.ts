import { createStore } from './store';
import type { YouTubeVideo } from '../data/types';

/** Favourite channel ids, most recently added first. */
export const favoritesStore = createStore<string[]>('driveplay.favorites', []);

/** Recently watched channel ids, most recent first. */
export const recentChannelsStore = createStore<string[]>('driveplay.recentChannels', []);

/** Recently watched YouTube videos, most recent first. */
export const recentVideosStore = createStore<YouTubeVideo[]>('driveplay.recentVideos', []);

export function toggleFavorite(id: string): void {
  favoritesStore.set((ids) => (ids.includes(id) ? ids.filter((x) => x !== id) : [id, ...ids]));
}

export function rememberChannel(id: string): void {
  recentChannelsStore.set((ids) => [id, ...ids.filter((x) => x !== id)].slice(0, 12));
}

export function rememberVideo(video: YouTubeVideo): void {
  recentVideosStore.set((list) =>
    [video, ...list.filter((v) => v.videoId !== video.videoId)].slice(0, 24),
  );
}
