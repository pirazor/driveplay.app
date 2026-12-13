import type { Channel } from './types';
import catalog from './channels.json';

/**
 * Bundled Live TV catalog — the sefirox.com channel lineup (source:
 * sefirox.com/api/channels) plus YouTube channels shown as TV channels
 * (entries with a `youtube` handle). This copy lets the app render instantly and work
 * even if the backend is unreachable; at runtime the backend's `/api/channels`
 * (same list + live health status) replaces it.
 *
 * `server/src/channels.json` is the same file — keep the two in sync.
 */
export const CHANNELS: Channel[] = catalog as Channel[];

export const GROUP_ORDER = ['National', 'News', 'Sports', 'Kids', 'Music', 'Documentary', 'International'];

export function groupsOf(channels: Channel[]): string[] {
  const present = new Set(channels.map((c) => c.group));
  return GROUP_ORDER.filter((g) => present.has(g));
}
