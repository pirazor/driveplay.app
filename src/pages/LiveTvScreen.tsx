import { useEffect, useMemo, useState } from 'react';
import { CHANNELS, groupsOf } from '../data/channels';
import type { Channel, MediaItem } from '../data/types';
import { ChannelCard } from '../components/ChannelCard';
import { Chips } from '../components/Chips';
import { usePlayer } from '../state/PlayerContext';
import { fetchChannels } from '../player/proxyClient';
import { favoritesStore, recentChannelsStore, toggleFavorite } from '../lib/library';

// The backend's catalog (with health status) replaces the bundled list once per page load.
let liveCatalog: Channel[] | null = null;

export function LiveTvScreen() {
  const { play } = usePlayer();
  const favorites = favoritesStore.use();
  const recents = recentChannelsStore.use();
  const [channels, setChannels] = useState<Channel[]>(liveCatalog ?? CHANNELS);
  const [group, setGroup] = useState<string>('All');

  useEffect(() => {
    let alive = true;
    const load = () =>
      fetchChannels()
        .then((list) => {
          if (!alive || list.length === 0) return;
          liveCatalog = list;
          setChannels(list);
        })
        .catch(() => {
          /* keep the bundled catalog */
        });
    void load();
    const id = window.setInterval(load, 5 * 60_000);
    return () => {
      alive = false;
      window.clearInterval(id);
    };
  }, []);

  const tabs = useMemo(
    () => [
      { value: 'All', label: 'All' },
      ...(favorites.length ? [{ value: 'Favorites', label: '★ Favourites' }] : []),
      ...(recents.length ? [{ value: 'Recent', label: 'Recent' }] : []),
      ...groupsOf(channels).map((g) => ({ value: g, label: g })),
    ],
    [channels, favorites.length, recents.length],
  );
  const activeGroup = tabs.some((t) => t.value === group) ? group : 'All';

  const visible = useMemo(() => {
    const byId = new Map(channels.map((c) => [c.id, c]));
    const pick = (ids: string[]) => ids.map((id) => byId.get(id)).filter((c): c is Channel => Boolean(c));
    if (activeGroup === 'Favorites') return pick(favorites);
    if (activeGroup === 'Recent') return pick(recents);
    const list = activeGroup === 'All' ? channels : channels.filter((c) => c.group === activeGroup);
    // Working channels first; offline ones sink to the end (stable otherwise).
    return [...list].sort((a, b) => Number(a.status === 'down') - Number(b.status === 'down'));
  }, [channels, activeGroup, favorites, recents]);

  const onSelect = (channel: Channel) => {
    const queue: MediaItem[] = visible.filter((c) => c.status !== 'down' || c.id === channel.id).map((c) => ({ kind: 'channel', channel: c }));
    play({ kind: 'channel', channel }, queue);
  };

  return (
    <>
      <header className="shrink-0 px-4 pb-2 pt-3">
        <Chips options={tabs} value={activeGroup} onChange={setGroup} />
      </header>
      <div className="scroll-area min-h-0 flex-1 px-4 pb-4">
        <div className="grid grid-cols-[repeat(auto-fill,minmax(8.75rem,1fr))] gap-3">
          {visible.map((c) => (
            <ChannelCard
              key={c.id}
              channel={c}
              favorite={favorites.includes(c.id)}
              onSelect={onSelect}
              onToggleFavorite={(ch) => toggleFavorite(ch.id)}
            />
          ))}
        </div>
        {visible.length === 0 && (
          <p className="py-10 text-center text-base text-white/45">Nothing here yet.</p>
        )}
      </div>
    </>
  );
}
